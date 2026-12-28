import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { evaluateConfigurablePunchCard, getMarketplaceConfig, parseBusinessFeatures, stampsExpired } from '../Config/marketplace'
import { formatMoney } from '../../Shared/money'
import { currentLocale, t } from '../Locale/translate'
import { ledgerDescription } from '../Money/entry-description'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'
import { buyersShareInstrumentOrAddress, linkedBuyerCustomers } from '../Order/buyer-identity'
import { orderPaymentSettled, settledOrderPayment } from '../Order/settled-payment'
import { activePass } from './membership-pass'
import { fullyRefunded } from './stamps'
import { walletCreditBalance } from './wallet-credit'

export { walletCreditBalance } from './wallet-credit'

/**
 * Retention and loyalty flywheel built to keep diners coming back without
 * taxing restaurants:
 * - Merchant punch cards (e.g. "8 orders -> $10 off your 9th") funded by the
 *   merchant voluntarily, owned directly with their regulars.
 * - Instant Tipami store credit wallet (used by self-serve partial refunds,
 *   substitutions, loyalty redemptions, and referrals).
 * - Local Co-op Membership Pass ($7.99/mo): waives Tipami's platform service
 *   and priority fees while keeping 100% of menu revenue for restaurants and
 *   100% of delivery fees + tips for couriers.
 * - Dual-sided referrals ("Give $10, Get $10") on a friend's first qualifying order.
 * - Neighborhood add-on bundles live in `Order/bundle.ts`.
 */

export interface LoyaltyCardView {
  cardUuid: string
  businessId: number
  businessSlug: string
  businessName: string
  stamps: number
  targetStamps: number
  rewardCents: number
  rewardPercent: number
  minOrderCents: number
  /** A full card whose reward can become credit now. */
  readyToRedeem: boolean
  /** A full card with a minimum order: its reward comes off an order at checkout. */
  redeemAtCheckout: boolean
  lifetimeRedemptions: number
}

import type { MembershipPassView } from './membership-pass'

export type { MembershipPassView }

export async function configureLoyaltyProgram(
  businessSlug: string,
  input: { targetStamps: number, rewardCents: number, rewardPercent?: number, minOrderCents?: number },
): Promise<{ ok: true, targetStamps: number, rewardCents: number, rewardPercent: number, minOrderCents: number } | { ok: false, status: 403 | 404 | 422, reason: string }> {
  const config = await getMarketplaceConfig()
  if (!config.features.loyalty)
    return { ok: false, status: 403, reason: t('loyalty_errors.disabled_platform') }

  const maxStamps = Math.max(1, config.loyalty.maxTargetStamps)
  const targetStamps = Math.max(0, Math.min(maxStamps, Math.round(Number(input.targetStamps) || 0)))
  const rewardCents = Math.max(0, Math.min(10000, Math.round(Number(input.rewardCents) || 0)))
  const rewardPercent = Math.max(0, Math.min(100, Math.round(Number(input.rewardPercent ?? 0) || 0)))
  const minOrderCents = Math.max(0, Math.min(20000, Math.round(Number(input.minOrderCents ?? 0) || 0)))

  if (targetStamps > 0 && rewardCents < 100 && rewardPercent < 5)
    return { ok: false, status: 422, reason: t('loyalty_errors.reward_required') }

  const biz = await db.selectFrom('businesses').where('slug', '=', businessSlug).select(['id']).executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: t('loyalty_errors.business_missing') }

  await db.updateTable('businesses').set({
    loyalty_target_stamps: targetStamps,
    loyalty_reward_cents: rewardCents,
    loyalty_reward_percent: rewardPercent,
    loyalty_min_order_cents: minOrderCents,
    updated_at: new Date().toISOString(),
  } as never).where('id', '=', Number(biz.id)).execute()

  return { ok: true, targetStamps, rewardCents, rewardPercent, minOrderCents }
}

export async function redeemLoyaltyCard(
  businessSlug: string,
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<{ ok: true, creditCents: number, rewardPercent: number, remainingStamps: number } | { ok: false, status: 403 | 404 | 409, reason: string }> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return { ok: false, status: 403, reason: t('loyalty_errors.sign_in') }

  const config = await getMarketplaceConfig()
  if (!config.features.loyalty)
    return { ok: false, status: 409, reason: t('loyalty_errors.disabled') }

  const biz = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', businessSlug)
    .where('businesses.deleted_at', 'is', null)
    .select(['businesses.id', 'businesses.name', 'businesses.loyalty_target_stamps', 'businesses.loyalty_reward_cents', 'businesses.loyalty_reward_percent', 'businesses.loyalty_min_order_cents', 'businesses.features_json', 'markets.currency'] as never)
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return { ok: false, status: 404, reason: t('loyalty_errors.business_missing') }
  if (!parseBusinessFeatures(biz.features_json).loyaltyEnabled)
    return { ok: false, status: 409, reason: t('loyalty_errors.paused') }

  const target = Number(biz.loyalty_target_stamps ?? 0)
  const rewardCents = Number(biz.loyalty_reward_cents ?? 0)
  const rewardPercent = Number(biz.loyalty_reward_percent ?? 0)
  if (target <= 0 || (rewardCents <= 0 && rewardPercent <= 0))
    return { ok: false, status: 409, reason: t('loyalty_errors.inactive') }

  // Credit can be spent on an order of any size, so a card with a minimum is
  // redeemed at checkout, where the order can be measured against it.
  const currency = String(biz.currency ?? 'usd').toLowerCase()
  const minimumCents = Number(biz.loyalty_min_order_cents ?? 0)
  if (minimumCents > 0)
    return { ok: false, status: 409, reason: t('loyalty_errors.redeem_at_checkout', { minimum: formatMoney(minimumCents, currency, currentLocale()) }) }

  // A percentage needs an order to be a percentage of. A fixed reward is paid as promised.
  const basisCents = rewardPercent > 0 ? Math.max(500, config.loyalty.percentageCreditBasisCents) : rewardCents

  return await db.transaction(async () => {
    // A buyer who ordered as a guest and signed in later has a card for each.
    const cards = await db.selectFrom('loyalty_cards')
      .where('business_id', '=', Number(biz.id))
      .where('customer_id', 'in', customerIds)
      .orderBy('stamps', 'desc')
      .orderBy('id', 'asc')
      .selectAll()
      .execute() as Array<Record<string, unknown>>
    const card = cards.find(row => !stampsExpired(row.updated_at, config)) ?? cards[0]

    if (!card || Number(card.stamps ?? 0) < target)
      return { ok: false as const, status: 409 as const, reason: t('loyalty_errors.collect_more', { target }) }

    const creditEval = evaluateConfigurablePunchCard({
      currentStamps: Number(card.stamps ?? 0),
      targetStamps: target,
      rewardCents,
      rewardPercent,
      lastStampAt: card.updated_at ? String(card.updated_at) : null,
    }, basisCents, config)
    if (creditEval.expired)
      return { ok: false as const, status: 409 as const, reason: t('loyalty_errors.expired') }
    if (!creditEval.canRedeem || creditEval.discountCents <= 0)
      return { ok: false as const, status: 409 as const, reason: t('loyalty_errors.collect_more', { target }) }
    const creditAmount = creditEval.discountCents

    const remaining = Number(card.stamps) - target
    await db.updateTable('loyalty_cards').set({
      stamps: remaining,
      lifetime_redemptions: Number(card.lifetime_redemptions ?? 0) + 1,
      updated_at: new Date().toISOString(),
    } as never).where('id', '=', Number(card.id)).execute()

    const creditUuid = crypto.randomUUID()
    await db.insertInto('store_credits').values({
      uuid: creditUuid,
      customer_id: Number(card.customer_id),
      business_id: Number(biz.id),
      amount_cents: creditAmount,
      currency,
      reason: rewardPercent > 0
        ? `${biz.name} stamp card reward (${rewardPercent}% off)`
        : `${biz.name} punch card reward`,
    } as never).executeTakeFirst()
    // The restaurant offers the card, so it pays for the reward. The platform
    // holds the amount until the buyer spends it.
    await db.insertInto('ledger_entries').values([
      { party_type: 'business' as const, party_id: Number(biz.id), amount_cents: -creditAmount, ...ledgerDescription('stamp_card_reward') },
      { party_type: 'platform' as const, party_id: 0, amount_cents: creditAmount, ...ledgerDescription('stamp_card_funding') },
    ].map(row => ({
      ...row, uuid: crypto.randomUUID(), order_id: null, kind: 'adjustment' as const, currency, external_reference: `stamp-card:${creditUuid}`,
    }))).execute()

    return { ok: true as const, creditCents: creditAmount, rewardPercent, remainingStamps: remaining }
  }, sqliteWriteOptions())
}

export async function previewCheckoutLoyaltyDiscount(
  businessSlug: string,
  buyer: { visitorToken: unknown, userId: number | null },
  orderSubtotalCents: number,
): Promise<{
  eligible: boolean
  cardId: number | null
  stamps: number
  targetStamps: number
  discountCents: number
  rewardPercent: number
  expired: boolean
  allowStackingWithPromos: boolean
}> {
  const config = await getMarketplaceConfig()
  const allowStackingWithPromos = config.loyalty.allowStackingWithPromos
  const unavailable = { eligible: false, cardId: null, stamps: 0, targetStamps: 0, discountCents: 0, rewardPercent: 0, expired: false, allowStackingWithPromos }
  if (!config.features.loyalty)
    return unavailable

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerIds.length)
    return unavailable

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id', 'loyalty_target_stamps', 'loyalty_reward_cents', 'loyalty_reward_percent', 'loyalty_min_order_cents', 'features_json'] as never)
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz || !parseBusinessFeatures(biz.features_json).loyaltyEnabled)
    return unavailable

  const target = Number(biz.loyalty_target_stamps ?? 0)
  if (target <= 0)
    return unavailable

  const cards = await db.selectFrom('loyalty_cards')
    .where('business_id', '=', Number(biz.id))
    .where('customer_id', 'in', customerIds)
    .select(['id', 'stamps', 'updated_at'])
    .orderBy('stamps', 'desc')
    .orderBy('id', 'asc')
    .execute()
  const terms = {
    targetStamps: target,
    rewardCents: Number(biz.loyalty_reward_cents ?? 0),
    rewardPercent: Number(biz.loyalty_reward_percent ?? 0),
    minimumOrderCents: Number(biz.loyalty_min_order_cents ?? 0),
  }
  const offers = cards.map(card => ({
    cardId: Number(card.id),
    evaluated: evaluateConfigurablePunchCard({
      ...terms,
      currentStamps: Number(card.stamps),
      lastStampAt: card.updated_at ?? null,
    }, orderSubtotalCents, config),
  }))
  const offer = offers.find(item => item.evaluated.canRedeem) ?? offers[0]
  if (!offer)
    return { ...unavailable, targetStamps: target }

  const { evaluated, cardId } = offer
  return {
    eligible: evaluated.canRedeem,
    cardId: evaluated.canRedeem ? cardId : null,
    stamps: evaluated.currentStamps,
    targetStamps: evaluated.targetStamps,
    discountCents: evaluated.discountCents,
    rewardPercent: evaluated.rewardPercent,
    expired: evaluated.expired,
    allowStackingWithPromos,
  }
}

const referralCurrencies = ['usd', 'eur'] as const
type ReferralCurrency = typeof referralCurrencies[number]
const referralRewardCents = 1000
const minimumReferralSubtotal = 2000

function referralCurrency(value: string): value is ReferralCurrency {
  return value === 'usd' || value === 'eur'
}

function openReferralCodes(customerIds: number[]) {
  return db.selectFrom('order_referrals')
    .where('referrer_customer_id', 'in', customerIds)
    .where('status', '=', 'pending')
    .where('referee_customer_id', 'is', null)
    .orderBy('id', 'asc')
    .select(['code', 'reward_cents', 'currency'])
}

/**
 * The buyer's first delivered order that Tipami was paid for, if it is big
 * enough to earn a referral. An earlier delivered order of any size means the
 * buyer is not new, so there is none.
 */
async function firstReferralOrder(customerIds: number[], minimumSubtotalCents: number) {
  if (!customerIds.length)
    return undefined
  const marks = customerIds.map(() => '?').join(',')
  const [first] = await db.unsafe(`
    SELECT orders.id, orders.customer_id, orders.currency, orders.subtotal_cents, businesses.name AS businessName
    FROM orders LEFT JOIN businesses ON businesses.id = orders.business_id
    WHERE orders.customer_id IN (${marks}) AND orders.status = 'DELIVERED' AND ${settledOrderPayment}
    ORDER BY orders.id ASC LIMIT 1
  `, customerIds).execute() as Array<{ id: number, customer_id: number, currency: string | null, subtotal_cents: number, businessName: string | null }>
  return first && Number(first.subtotal_cents) >= minimumSubtotalCents ? first : undefined
}

function priorReferralReward(customerIds: number[]) {
  return db.selectFrom('order_referrals').where('referee_customer_id', 'in', customerIds)
    .where('status', 'in', ['rewarded', 'reversed']).select('id').executeTakeFirst()
}

/**
 * Referral credit is real money in a wallet, so it goes only to accounts with
 * a verified email address: a guest browser or a throwaway sign-up costs
 * nothing to make, a confirmed inbox costs something.
 */
async function verifiedAccount(userId: number | null | undefined): Promise<boolean> {
  if (!userId)
    return false
  const row = await db.selectFrom('users')
    .where('id', '=', userId)
    .select(['email_verified_at'])
    .executeTakeFirst() as { email_verified_at: string | null } | undefined
  return row?.email_verified_at != null && row.email_verified_at !== ''
}

/** Mail the account a link to verify its email address. False when nothing was sent (already verified, or asked within the last minute). */
export async function sendReferralVerification(userId: number): Promise<boolean> {
  const user = await db.selectFrom('users')
    .where('id', '=', userId)
    .select(['id', 'email', 'name', 'email_verified_at'])
    .executeTakeFirst() as { id: number, email: string, name: string | null, email_verified_at: string | null } | undefined
  if (!user)
    return false
  try {
    const { resendVerificationEmail } = await import('@stacksjs/auth')
    const result = await resendVerificationEmail({ id: Number(user.id), email: user.email, name: user.name ?? undefined, email_verified_at: user.email_verified_at })
    return result.success
  }
  catch (error) {
    log.error('The referral verification email could not be sent', { userId, error })
    return false
  }
}

async function verifiedCustomer(customerId: number): Promise<boolean> {
  const [row] = await db.unsafe(`
    SELECT users.email_verified_at FROM customers JOIN users ON users.id = customers.user_id WHERE customers.id = ?
  `, [customerId]).execute() as Array<{ email_verified_at: string | null }>
  return row?.email_verified_at != null && row.email_verified_at !== ''
}

async function referralMinimum(): Promise<number> {
  const config = await getMarketplaceConfig()
  return Math.max(0, Number(config.referrals.consumerMinOrderCents ?? minimumReferralSubtotal))
}

export async function referralOverview(buyer: { visitorToken: unknown, userId: number | null }) {
  const config = await getMarketplaceConfig()
  const minSubtotal = await referralMinimum()
  const ids = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  const verified = await verifiedAccount(buyer.userId)
  const linked = ids.length ? await linkedBuyerCustomers(ids) : []
  const [codes, order, rewarded] = ids.length
    ? await Promise.all([openReferralCodes(ids).execute(), firstReferralOrder(linked, minSubtotal), priorReferralReward(linked)])
    : [[], undefined, undefined] as const
  const currency = String(order?.currency ?? '').toLowerCase()
  return {
    signedIn: buyer.userId != null,
    rewarded: Boolean(rewarded),
    /** Whether this account can earn referral credit at all: signed in, with a verified email address. */
    verified,
    minimumSubtotalCents: minSubtotal,
    offers: await Promise.all(referralCurrencies.map(async curr => {
      const pending = codes.find(row => row.currency.toLowerCase() === curr)
      const configuredReward = Number(config.referrals.consumerRewardCents[curr] ?? referralRewardCents)
      return {
        currency: curr,
        code: pending?.code ? String(pending.code) : null,
        rewardCents: Number(pending?.reward_cents ?? configuredReward),
        walletBalanceCents: await walletCreditBalance(ids, curr),
      }
    })),
    // The first order is the buyer's own: one placed under a linked identity
    // means they are not new.
    eligibleOrder: verified && order && !await fullyRefunded(Number(order.id)) && ids.includes(Number(order.customer_id)) && currency && referralCurrency(currency) && !rewarded
      ? { id: Number(order.id), currency, businessName: String(order.businessName ?? '') }
      : null,
  }
}

export async function getOrCreateReferralCode(
  buyer: { visitorToken: unknown, userId: number | null },
  currency = 'usd',
): Promise<{ ok: true, code: string, rewardCents: number, currency: string } | { ok: false, status: 403 | 422, reason: string, code?: 'email_unverified' }> {
  const chosen = currency.toLowerCase()
  if (!referralCurrency(chosen))
    return { ok: false, status: 422, reason: t('referrals.wrong_currency') }
  if (!buyer.userId)
    return { ok: false, status: 403, reason: t('referrals.session_required') }
  if (!await verifiedAccount(buyer.userId))
    return { ok: false, status: 403, reason: t('referrals.verified_required'), code: 'email_unverified' }
  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, 'Local Member')
  if (!customerId)
    return { ok: false, status: 403, reason: t('referrals.session_required') }

  const config = await getMarketplaceConfig()
  const configuredReward = Number(config.referrals.consumerRewardCents[chosen] ?? referralRewardCents)

  return await db.transaction(async () => {
    const ids = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
    if (!ids.includes(customerId))
      return { ok: false, status: 403, reason: t('referrals.session_required') }
    const pending = (await openReferralCodes(ids).execute()).find(row => row.currency.toLowerCase() === chosen)
    if (pending)
      return { ok: true, code: pending.code, rewardCents: pending.reward_cents, currency: chosen }

    const code = `TIP-${crypto.randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`
    await db.insertInto('order_referrals').values({
      uuid: crypto.randomUUID(),
      referrer_customer_id: customerId,
      referee_customer_id: null,
      code,
      status: 'pending',
      reward_cents: configuredReward,
      currency: chosen,
    }).execute()
    return { ok: true, code, rewardCents: configuredReward, currency: chosen }
  }, sqliteWriteOptions())
}

/**
 * Pay a referral: both sides get store credit once the friend's first order
 * has been paid for and delivered.
 *
 * A referral is one real person bringing another, so it is refused when the
 * two cannot be told apart: either side without a verified email address, a
 * friend whose linked identities (account, card, address; see
 * `linkedBuyerCustomers`) include the referrer, or the two sharing a paying
 * card or a delivery address.
 */
export async function redeemReferralCode(
  code: string,
  refereeBuyer: { visitorToken: unknown, userId: number | null },
  orderId: number,
): Promise<{ ok: true, rewardCents: number } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }> {
  const cleanCode = String(code ?? '').trim().toUpperCase()
  if (!cleanCode)
    return { ok: false, status: 422, reason: t('referrals.code_required') }
  if (!Number.isSafeInteger(orderId) || orderId < 1)
    return { ok: false, status: 422, reason: t('referrals.choose_order') }
  if (!await verifiedAccount(refereeBuyer.userId))
    return { ok: false, status: 403, reason: t('referrals.verified_required') }
  const minimum = await referralMinimum()

  return await db.transaction(async () => {
    const buyerIds = await customerIdsForBuyer(refereeBuyer.visitorToken, refereeBuyer.userId)
    if (!buyerIds.length)
      return { ok: false as const, status: 403 as const, reason: t('referrals.choose_order') }

    const order = await db.selectFrom('orders')
      .where('id', '=', orderId)
      .where('customer_id', 'in', buyerIds)
      .select(['customer_id', 'status', 'subtotal_cents', 'currency'])
      .executeTakeFirst()
    if (order?.customer_id == null)
      return { ok: false as const, status: 404 as const, reason: t('referrals.order_missing') }
    const subtotal = Number(order.subtotal_cents)
    if (order.status !== 'DELIVERED' || !Number.isSafeInteger(subtotal) || subtotal < minimum || !await orderPaymentSettled(orderId) || await fullyRefunded(orderId))
      return { ok: false as const, status: 422 as const, reason: t('referrals.order_not_eligible', { minimum: (minimum / 100).toFixed(2) }) }

    const ref = await db.selectFrom('order_referrals').where('code', '=', cleanCode).selectAll().executeTakeFirst()
    if (!ref)
      return { ok: false as const, status: 404 as const, reason: t('referrals.code_missing') }
    if (ref.status !== 'pending' || ref.referee_customer_id != null)
      return { ok: false as const, status: 409 as const, reason: t('referrals.code_used') }

    const friend = await linkedBuyerCustomers(buyerIds)
    if (friend.includes(ref.referrer_customer_id))
      return { ok: false as const, status: 409 as const, reason: t('referrals.own_code') }
    if (!await verifiedCustomer(ref.referrer_customer_id))
      return { ok: false as const, status: 409 as const, reason: t('referrals.referrer_unverified') }
    if (await buyersShareInstrumentOrAddress(await linkedBuyerCustomers([ref.referrer_customer_id]), friend))
      return { ok: false as const, status: 409 as const, reason: t('referrals.same_household') }

    const currency = ref.currency.toLowerCase()
    if (order.currency?.toLowerCase() !== currency)
      return { ok: false as const, status: 422 as const, reason: t('referrals.wrong_currency') }

    const firstOrder = await firstReferralOrder(friend, minimum)
    if (Number(firstOrder?.id) !== orderId || await priorReferralReward(friend))
      return { ok: false as const, status: 409 as const, reason: t('referrals.first_order') }

    await db.updateTable('order_referrals').set({
      referee_customer_id: order.customer_id,
      status: 'rewarded',
      order_id: orderId,
      updated_at: new Date().toISOString(),
    }).where('id', '=', ref.id).execute()

    for (const targetCustomerId of [ref.referrer_customer_id, order.customer_id]) {
      await db.insertInto('store_credits').values({
        uuid: crypto.randomUUID(),
        customer_id: targetCustomerId,
        business_id: null,
        amount_cents: ref.reward_cents,
        currency,
        reason: targetCustomerId === order.customer_id ? `Welcome referral reward (${cleanCode})` : `Friend referral reward (${cleanCode})`,
        order_id: orderId,
      }).executeTakeFirst()
    }

    return { ok: true as const, rewardCents: ref.reward_cents }
  }, sqliteWriteOptions())
}

export async function buyerLoyaltyOverview(
  buyer: { visitorToken: unknown, userId: number | null },
  currency = 'usd',
): Promise<{
  walletBalanceCents: number
  currency: string
  cards: LoyaltyCardView[]
  membership: MembershipPassView | null
  referralCode: string | null
}> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  const walletBalanceCents = await walletCreditBalance(customerIds, currency)

  const cards: LoyaltyCardView[] = []
  if (customerIds.length > 0) {
    const rows = await db.unsafe(`
      SELECT
        lc.uuid, lc.business_id, lc.stamps, lc.lifetime_redemptions, lc.updated_at,
        b.slug, b.name, b.loyalty_target_stamps, b.loyalty_reward_cents, b.loyalty_reward_percent, b.loyalty_min_order_cents
      FROM loyalty_cards lc
      JOIN businesses b ON b.id = lc.business_id
      WHERE lc.customer_id IN (${customerIds.map(() => '?').join(',')})
        AND b.loyalty_target_stamps > 0
        AND b.deleted_at IS NULL
      ORDER BY lc.updated_at DESC
    `, customerIds).execute() as Array<Record<string, unknown>>

    const config = await getMarketplaceConfig()
    const now = new Date()
    for (const r of rows) {
      const target = Number(r.loyalty_target_stamps ?? 0)
      // Checkout would refuse an expired card, so it does not show its old stamps.
      const stamps = stampsExpired(r.updated_at, config, now) ? 0 : Number(r.stamps ?? 0)
      cards.push({
        cardUuid: String(r.uuid),
        businessId: Number(r.business_id),
        businessSlug: String(r.slug),
        businessName: String(r.name),
        stamps,
        targetStamps: target,
        rewardCents: Number(r.loyalty_reward_cents ?? 0),
        rewardPercent: Number(r.loyalty_reward_percent ?? 0),
        minOrderCents: Number(r.loyalty_min_order_cents ?? 0),
        readyToRedeem: target > 0 && stamps >= target && Number(r.loyalty_min_order_cents ?? 0) === 0,
        redeemAtCheckout: target > 0 && stamps >= target && Number(r.loyalty_min_order_cents ?? 0) > 0,
        lifetimeRedemptions: Number(r.lifetime_redemptions ?? 0),
      })
    }
  }

  const membership = await activePass(buyer.userId, Date.now())

  const pendingReferral = customerIds.length
    ? (await openReferralCodes(customerIds).execute()).find(row => row.currency.toLowerCase() === currency.toLowerCase())
    : undefined

  return {
    walletBalanceCents,
    currency: currency.toLowerCase(),
    cards,
    membership,
    referralCode: pendingReferral?.code ?? null,
  }
}
