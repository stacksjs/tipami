import type { GroupViewer } from './group'
import type { PaymentSetup } from '../Payment/checkout'
import type { NativeGroupShareGrant } from '../Payment/native-handoff'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import type { VerifiedGroupPaymentIntent } from '../Payment/group-card'
import { fullyCaptured, retrieveStripePaymentIntent } from '../Payment/group-card'
import { sameGroupMerchant, savedGroupCheckout } from './group-settlement'
import { destinationIsReady } from '../Payment/merchant-connect'
import { connectAllocation, orderConnectDestination } from '../Payment/order-connect'
import { MIN_STRIPE_CHARGE_CENTS, sandboxKeys } from '../Payment/sandbox'
import { readOrderInput } from './api'
import { groupPaymentOpen } from './group'
import { priceGroupSplit } from './place'
import { lineTotalCents } from './pricing'
import { customerIdsForBuyer } from '../Visitor/identity'

/**
 * Split-pay group delivery (fusing Tipami's group order builder with
 * cent-conserving proportional bill splitting).
 *
 * Unlike single-payer group carts where one colleague has to front $180 for
 * the office lunch, Tipami computes each member's exact share of food,
 * delivery fee, service fee, tax, and tip using largest-remainder rounding
 * so the sum of shares ALWAYS equals the exact order total to the cent.
 */

export interface GroupShareView {
  id: number
  uuid: string
  memberName: string
  subtotalCents: number
  feeShareCents: number
  taxShareCents: number
  tipShareCents: number
  amountCents: number
  currency: string
  status: 'pending' | 'paid' | 'refunded' | 'cancelled'
  paidAt: string | null
}

export interface GroupSplitSummary {
  code: string
  paymentMode: 'host' | 'split'
  currency: string
  totalCents: number
  paidCents: number
  remainingCents: number
  allPaid: boolean
  shares: GroupShareView[]
}

/**
 * Largest-remainder proportional cent allocation. Guarantees that the returned
 * integer array sums to `totalCents` exactly with zero drift.
 */
function allocateProportionally(weights: number[], totalCents: number): number[] {
  const n = weights.length
  if (n === 0 || totalCents <= 0)
    return Array.from({ length: n }, () => 0)

  const sumWeights = weights.reduce((a, b) => a + Math.max(0, b), 0)
  const effectiveWeights = sumWeights > 0 ? weights.map(w => Math.max(0, w)) : Array.from({ length: n }, () => 1)
  const denom = effectiveWeights.reduce((a, b) => a + b, 0)

  const exact = effectiveWeights.map(w => (w * totalCents) / denom)
  const floors = exact.map(v => Math.floor(v))
  const remainder = totalCents - floors.reduce((a, b) => a + b, 0)

  const order = exact
    .map((v, i) => ({ i, frac: v - floors[i]! }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)

  for (let k = 0; k < remainder; k++) {
    const idx = order[k % n]!.i
    floors[idx] = (floors[idx] ?? 0) + 1
  }
  return floors
}

function shapeShare(row: Record<string, unknown>): GroupShareView {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    memberName: String(row.member_name),
    subtotalCents: Number(row.subtotal_cents ?? 0),
    feeShareCents: Number(row.fee_share_cents ?? 0),
    taxShareCents: Number(row.tax_share_cents ?? 0),
    tipShareCents: Number(row.tip_share_cents ?? 0),
    amountCents: Number(row.amount_cents ?? 0),
    currency: String(row.currency ?? 'usd'),
    status: row.status === 'paid' || row.status === 'refunded' || row.status === 'cancelled' ? row.status : 'pending',
    paidAt: row.paid_at ? String(row.paid_at) : null,
  }
}

type SplitResult = { ok: true, summary: GroupSplitSummary } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }

export async function enableGroupSplitPay(
  code: string,
  host: { visitorToken: unknown, userId: number | null },
  choices: Record<string, unknown> = {},
): Promise<SplitResult> {
  return db.transaction(async (): Promise<SplitResult> => {
    const group = await db.selectFrom('group_orders')
      .join('businesses', 'businesses.id', '=', 'group_orders.business_id')
      .where('group_orders.code', '=', code)
      .select(['group_orders.id', 'group_orders.customer_id', 'group_orders.payment_mode', 'businesses.slug'])
      .executeTakeFirst() as { id: number, customer_id: number, payment_mode: string, slug: string } | undefined
    if (!group)
      return { ok: false, status: 404, reason: 'Group order not found.' }
    const hostIds = await customerIdsForBuyer(host.visitorToken, host.userId)
    if (!hostIds.includes(Number(group.customer_id)))
      return { ok: false, status: 403, reason: 'Only the host can enable split pay for this group.' }
    if (group.payment_mode === 'split')
      return { ok: false, status: 409, reason: 'Reopen the group before splitting it again.' }
    if (['deliveryFeeCents', 'serviceFeeCents', 'taxCents'].some(key => choices[key] !== undefined))
      return { ok: false, status: 422, reason: 'Fees and tax are calculated at checkout.' }

    const input = readOrderInput({ ...choices, businessSlug: group.slug, groupCode: code, lines: [], visitorToken: host.visitorToken })
    if ('reason' in input)
      return { ok: false, status: 422, reason: input.reason }
    if (input.walletCreditCents || input.paymentPreference === 'wallet')
      return { ok: false, status: 422, reason: 'Wallet credit cannot be split across diners.' }

    const quote = await priceGroupSplit({ ...input, userId: host.userId })
    if (!quote.ok)
      return { ok: false, status: quote.code === 'group_unavailable' ? 409 : 422, reason: quote.reason }

    const { pricing, groupMembers, currency, inclusiveTax } = quote
    if (choices.expectedTotalCents !== undefined && choices.expectedTotalCents !== pricing.totalCents)
      return { ok: false, status: 409, reason: 'The total changed. Review the order before splitting it.' }

    const merchantDestination = await orderConnectDestination(group.slug)
    if (merchantDestination && (!connectAllocation(pricing, 0)
      || merchantDestination.country !== (currency === 'usd' ? 'US' : currency === 'eur' ? 'DE' : null)))
      return { ok: false, status: 409, reason: 'The restaurant cannot receive this payment.' }

    // Dish offers belong to the diner who chose the dish. Allocate the remaining
    // order-wide discount, fees and tips without charging inclusive VAT twice.
    const members = [...groupMembers.entries()]
    const weights = members.map(([, member]) => member.subtotalCents)
    const food = allocateProportionally(weights, pricing.subtotalCents - pricing.discountCents)
    const fees = allocateProportionally(food, pricing.deliveryFeeCents + pricing.serviceFeeCents)
    const tax = allocateProportionally(food, inclusiveTax ? 0 : pricing.taxCents)
    const tips = allocateProportionally(food, pricing.tipCents + pricing.storeTipCents)
    const amounts = food.map((subtotal, i) => subtotal + fees[i]! + tax[i]! + tips[i]!)
    if (amounts.reduce((sum, amount) => sum + amount, 0) !== pricing.totalCents)
      return { ok: false, status: 409, reason: 'The shares do not match the checkout total.' }
    if (amounts.some(amount => amount < MIN_STRIPE_CHARGE_CENTS))
      return { ok: false, status: 422, reason: 'A share is below the card minimum. Pay together instead.' }

    await db.updateTable('group_orders')
      .set({ status: 'locked', payment_mode: 'split', updated_at: new Date().toISOString() } as never)
      .where('id', '=', Number(group.id))
      .execute()

    await db.insertInto('group_checkouts').values({
      group_order_id: Number(group.id),
      checkout: JSON.stringify({ ...quote.checkout, merchantDestination }),
      items: JSON.stringify(quote.items),
    } as never).execute()

    for (const [i, [memberKey, member]] of members.entries()) {
      await db.insertInto('group_order_shares').values({
        uuid: crypto.randomUUID(),
        group_order_id: Number(group.id),
        member_key: memberKey,
        member_name: member.name,
        subtotal_cents: food[i]!,
        fee_share_cents: fees[i]!,
        tax_share_cents: tax[i]!,
        tip_share_cents: tips[i]!,
        amount_cents: amounts[i]!,
        currency,
        status: 'pending',
      } as never).executeTakeFirst()
    }
    return { ok: true, summary: (await groupSplitSummary(code))! }
  }, sqliteWriteOptions())
}

export async function groupSplitSummary(code: string, host?: GroupViewer): Promise<GroupSplitSummary | null> {
  const group = await db.selectFrom('group_orders')
    .where('code', '=', code)
    .select(['id', 'customer_id', 'code', 'payment_mode', 'status'])
    .executeTakeFirst() as { id: number, customer_id: number, code: string, status: string, payment_mode?: string } | undefined
  if (!group)
    return null

  if (host && !(await customerIdsForBuyer(host.visitorToken, host.userId)).includes(Number(group.customer_id)))
    return null

  const rows = await db.selectFrom('group_order_shares')
    .where('group_order_id', '=', Number(group.id))
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as unknown as Array<Record<string, unknown>>

  const shares = rows.map(shapeShare)
  const totalCents = shares.reduce((s, r) => s + r.amountCents, 0)
  const paidCents = shares.filter(r => r.status === 'paid').reduce((s, r) => s + r.amountCents, 0)
  const currency = shares[0]?.currency ?? 'usd'

  return {
    code: String(group.code),
    paymentMode: group.payment_mode === 'split' ? 'split' : 'host',
    currency,
    totalCents,
    paidCents,
    remainingCents: group.status === 'cancelled' ? 0 : Math.max(0, totalCents - paidCents),
    allPaid: group.status !== 'cancelled' && shares.length > 0 && paidCents >= totalCents,
    shares,
  }
}

type SplitQuote = Extract<Awaited<ReturnType<typeof priceGroupSplit>>, { ok: true }>

/** A group invitation is not a receipt. Resolve the viewer independently of
 * display names and the publicly visible share UUIDs. */
export async function myGroupCheckout(code: string, viewer: GroupViewer) {
  const ids = await customerIdsForBuyer(viewer.visitorToken, viewer.userId)
  const denied = { ok: false, status: 403, reason: 'Only participants can view this checkout.' } as const
  if (!ids.length)
    return denied
  // Keep the share and quote in one read transaction across host edits.
  const snapshot = await db.transaction(async () => {
    const group = await db.selectFrom('group_orders')
      .where('code', '=', code).where('payment_mode', '=', 'split')
      .select(['id', 'customer_id', 'status']).executeTakeFirst()
    if (!group)
      return null
    const host = ids.includes(Number(group.customer_id))
    const shares = await db.selectFrom('group_order_shares')
      .where('group_order_id', '=', Number(group.id)).orderBy('id', 'asc')
      .selectAll().execute() as unknown as Record<string, unknown>[]
    const index = shares.findIndex(row => ids.some(id => row.member_key === `c${id}`))
    if (!host && index === -1)
      return 'denied' as const
    const saved = await db.selectFrom('group_checkouts')
      .where('group_order_id', '=', Number(group.id))
      .select(['checkout', 'items']).executeTakeFirst()
    if (!saved)
      return null
    const intents = shares.flatMap(row => row.stripe_payment_intent_id ? [String(row.stripe_payment_intent_id)] : [])
    const payments = intents.length
      ? await db.selectFrom('payments').where('transaction_id', 'in', intents)
        .select(['transaction_id', 'reference_number', 'refund_amount']).execute()
      : []
    const refunds = shares.map(row => {
      if (row.status === 'refunded')
        return Number(row.amount_cents)
      const payment = payments.find(item => item.transaction_id === row.stripe_payment_intent_id && item.reference_number === row.uuid)
      return Number(payment?.refund_amount ?? 0)
    })
    const order = group.status === 'ordered'
      ? await db.selectFrom('orders').where('group_order_id', '=', Number(group.id))
        .select(['status', 'tracking_token']).executeTakeFirst()
      : null
    const status = order && ['CANCELLED', 'REFUNDED'].includes(String(order.status))
      ? 'cancelled' : group.status === 'locked' && !await groupPaymentOpen(code) ? 'expired' : String(group.status)
    const diners = shares.map((row, i) => ({
      name: String(row.member_name),
      mine: i === index,
      status: refunds[i]! > 0 && refunds[i]! >= Number(row.amount_cents) ? 'refunded' : shapeShare(row).status,
    }))
    return {
      host, shares, index, saved, status, diners,
      trackingToken: host ? order?.tracking_token ?? null : null,
      refundedCents: refunds[index] ?? 0,
    }
  })
  if (snapshot === 'denied')
    return denied
  if (!snapshot)
    return { ok: false, status: 404, reason: 'No saved split checkout for this group.' } as const

  const { host, shares, index, saved } = snapshot
  const own = shares[index]
  const { checkout } = savedGroupCheckout(String(saved.checkout))
  const lines = JSON.parse(String(saved.items)) as SplitQuote['items']
  const items = own ? lines.filter(line => line.memberKey === own.member_key).map(({ item }) => ({ ...item, totalCents: lineTotalCents(item) })) : []
  const share = own ? shapeShare(own) : null
  const discountCents = share ? items.reduce((sum, line) => sum + line.totalCents, 0) - share.subtotalCents : 0
  const includedTaxCents = checkout.inclusiveTax && share
    ? allocateProportionally(shares.map(row => Number(row.subtotal_cents)), checkout.pricing.taxCents)[index]!
    : 0
  const receipt = (share?.status === 'paid' || share?.status === 'refunded') && share.paidAt && own?.stripe_payment_intent_id
    ? { reference: share.uuid, refundedCents: snapshot.refundedCents, paidAt: share.paidAt, amountCents: share.amountCents, currency: share.currency }
    : null
  return {
    ok: true as const,
    data: {
      isHost: host, businessSlug: checkout.businessSlug, status: snapshot.status, trackingToken: snapshot.trackingToken,
      hasCard: Boolean(own?.stripe_payment_intent_id),
      canReopen: host && snapshot.status === 'locked' && shares.every(row => row.status === 'pending' && !row.stripe_payment_intent_id),
      diners: snapshot.diners,
      businessName: checkout.businessName, fulfilment: checkout.fulfilment, scheduledFor: checkout.scheduledFor,
      timeZone: checkout.timeZone, inclusiveTax: checkout.inclusiveTax,
      items, discountCents, includedTaxCents, share, receipt, ...(host ? { checkout } : {}),
    },
  }
}

type GroupCardRequest = {
  cancel: boolean
  intentId: string | null
  amount: number
  currency: string
  metadata: { groupOrderId: string, groupShareUuid: string }
}

export type GroupCardProvider = (request: GroupCardRequest) => Promise<(VerifiedGroupPaymentIntent & { clientSecret: string | null }) | null>

const stripeGroupCard: GroupCardProvider = async ({ intentId, amount, currency, metadata, cancel }) => {
  if ('reason' in sandboxKeys())
    return null
  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  const { connectCheckoutMethods } = await import('../Payment/checkout')
  let intent = intentId
    ? await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] })
    : await stripe.paymentIntents.create({
        amount, currency, metadata, ...connectCheckoutMethods(currency, false),
      }, { idempotencyKey: stacksIdempotencyKey('tipami.group.share', metadata.groupShareUuid) })
  if (cancel && intentId && intent.id === intentId && intent.livemode === false
    && intent.metadata?.groupShareUuid === metadata.groupShareUuid && intent.metadata.groupOrderId === metadata.groupOrderId
    && intent.amount === amount && intent.currency === currency && intent.amount_received === 0
    && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(intent.status)) {
    intent = await stripe.paymentIntents.cancel(intentId, {}, {
      idempotencyKey: stacksIdempotencyKey('tipami.group.cancel', metadata.groupShareUuid, intentId),
    })
  }
  if (intent.transfer_data || intent.application_fee_amount || (intent.status === 'succeeded' && !fullyCaptured(intent)))
    return null
  return {
    id: intent.id, status: intent.status, livemode: intent.livemode, amount: intent.amount,
    amountReceived: intent.amount_received, currency: intent.currency,
    metadata: intent.metadata ?? {}, clientSecret: intent.client_secret,
  }
}

type SplitActor = { visitorToken: unknown, userId: number | null } | { customerId: number }

async function actorCustomerIds(actor: SplitActor): Promise<number[]> {
  if ('customerId' in actor)
    return Number.isSafeInteger(actor.customerId) && actor.customerId > 0 ? [actor.customerId] : []
  return customerIdsForBuyer(actor.visitorToken, actor.userId)
}

type CardResult =
  | { ok: true, state: 'ready', clientSecret: string, intentId: string, amountCents: number, currency: string }
  | { ok: true, state: 'paid', summary: GroupSplitSummary, amountCents: number, currency: string }
  | { ok: true, state: 'processing' }
  | { ok: true, state: 'canceled', summary: GroupSplitSummary }
  | { ok: false, status: 403 | 404 | 409 | 422 | 503, reason: string }

/** Only the diner gets the client secret. Bind the unconfirmed intent before
 * returning it, so a host reopening during creation never leaves a payable link. */
export async function prepareGroupCard(
  code: string,
  shareUuid: string,
  actor: SplitActor,
  provider: GroupCardProvider = stripeGroupCard,
  operation: 'resume' | 'cancel' = 'resume',
  checkDestination = destinationIsReady,
): Promise<CardResult> {
  const share = await db.selectFrom('group_order_shares')
    .join('group_orders', 'group_orders.id', '=', 'group_order_shares.group_order_id')
    .join('group_checkouts', 'group_checkouts.group_order_id', '=', 'group_orders.id')
    .join('businesses', 'businesses.id', '=', 'group_orders.business_id')
    .where('group_orders.code', '=', code)
    .where('group_order_shares.uuid', '=', shareUuid)
    .select(['group_order_shares.*', 'businesses.slug', 'group_orders.status as group_status', 'group_checkouts.checkout'])
    .executeTakeFirst() as {
      slug: string, checkout: string, group_status: string, group_order_id: number, member_key: string, amount_cents: number, currency: string,
      status: string, stripe_payment_intent_id: string | null
    } | undefined
  if (!share)
    return { ok: false, status: 404, reason: 'Group share not found.' }
  const ids = await actorCustomerIds(actor)
  if (!ids.some(id => `c${id}` === share.member_key))
    return { ok: false, status: 403, reason: 'Only the diner can start this payment.' }
  if (share.group_status === 'cancelled')
    return { ok: false, status: 409, reason: 'This payment is no longer available.' }
  const amount = Number(share.amount_cents)
  const currency = share.currency.toLowerCase()
  if (share.status === 'paid')
    return { ok: true, state: 'paid', summary: (await groupSplitSummary(code))!, amountCents: amount, currency }

  const closed = { ok: false, status: 409, reason: 'This payment is no longer available.' } as const
  if (share.status !== 'pending')
    return closed
  const intentId = share.stripe_payment_intent_id
  const cancel = operation === 'cancel'
  const { merchantDestination } = savedGroupCheckout(share.checkout)
  async function merchantReady() {
    if (!sameGroupMerchant(merchantDestination, await orderConnectDestination(share!.slug)))
      return false
    return !merchantDestination || checkDestination(merchantDestination.businessId, merchantDestination.id,
      merchantDestination.stripeAccountId).catch(() => false)
  }
  if (!intentId && (cancel || !await groupPaymentOpen(code) || !await merchantReady()))
    return closed
  const metadata = { groupOrderId: String(share.group_order_id), groupShareUuid: shareUuid }
  const intent = await provider({ intentId, amount, currency, metadata, cancel }).catch(() => null)
  if (!intent)
    return { ok: false, status: 503, reason: 'Could not check the card payment. Try again.' }
  if (intent.livemode !== false || !/^pi_[a-zA-Z0-9_]+$/.test(intent.id) || (intentId && intent.id !== intentId)
    || intent.amount !== amount || intent.currency !== currency || intent.metadata?.groupShareUuid !== shareUuid
    || intent.metadata.groupOrderId !== String(share.group_order_id))
    return closed
  if (intent.status === 'succeeded' && intentId) {
    const result = await markGroupSharePaid(code, shareUuid, intentId, actor, async () => intent)
    if (result.ok)
      return { ...result, state: 'paid', amountCents: amount, currency }
    // A concurrent recovery may have committed while the provider was answering.
    // Only resume the identical receipt. Duplicate settlement still returns 409.
    if (result.status === 409) {
      const receipt = await db.selectFrom('group_order_shares')
        .where('uuid', '=', shareUuid).where('status', '=', 'paid')
        .where('stripe_payment_intent_id', '=', intentId).select(['id']).executeTakeFirst()
      if (receipt)
        return { ok: true, state: 'paid', summary: (await groupSplitSummary(code))!, amountCents: amount, currency }
    }
    return result
  }
  if (intent.status === 'processing' && intentId)
    return { ok: true, state: 'processing' }
  if (intent.status === 'canceled' && intentId && intent.amountReceived === 0) {
    // A new attempt needs a fresh Stripe idempotency key. Retire the old
    // share URL as well, so delayed browser callbacks cannot use it again.
    return db.transaction(async (): Promise<CardResult> => {
      const pending = await db.selectFrom('group_order_shares')
        .where('uuid', '=', shareUuid).where('status', '=', 'pending')
        .where('stripe_payment_intent_id', '=', intentId).select(['id']).executeTakeFirst()
      if (!pending)
        return closed
      await db.updateTable('group_order_shares')
        .set({ uuid: crypto.randomUUID(), stripe_payment_intent_id: null, updated_at: new Date().toISOString() } as never)
        .where('id', '=', Number(pending.id)).execute()
      return { ok: true, state: 'canceled', summary: (await groupSplitSummary(code))! }
    }, sqliteWriteOptions())
  }
  const secret = intent.clientSecret
  if (cancel || !secret || !['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(intent.status))
    return closed

  if (intentId && !await merchantReady())
    return closed
  return db.transaction(async (): Promise<CardResult> => {
    if (!await groupPaymentOpen(code) || !sameGroupMerchant(merchantDestination, await orderConnectDestination(share.slug)))
      return closed
    const current = await db.selectFrom('group_order_shares').where('uuid', '=', shareUuid)
      .select(['status', 'stripe_payment_intent_id']).executeTakeFirst()
    if (current?.status !== 'pending' || (current.stripe_payment_intent_id && current.stripe_payment_intent_id !== intent.id))
      return closed
    if (!current.stripe_payment_intent_id) {
      const used = await db.selectFrom('group_order_shares').where('stripe_payment_intent_id', '=', intent.id).select(['id']).executeTakeFirst()
      if (used)
        return closed
      await db.updateTable('group_order_shares')
        .set({ stripe_payment_intent_id: intent.id, updated_at: new Date().toISOString() } as never)
        .where('uuid', '=', shareUuid).execute()
    }
    return { ok: true, state: 'ready', clientSecret: secret, intentId: intent.id, amountCents: amount, currency }
  }, sqliteWriteOptions())
}

/**
 * Describe a native diner's own split-bill share, reconciling an existing
 * Stripe intent before issuing a scoped browser handoff grant.
 */
export async function nativeGroupSharePayment(
  code: string,
  actor: SplitActor,
  provider: GroupCardProvider = stripeGroupCard,
  checkDestination = destinationIsReady,
): Promise<{ state: 'complete' | 'closed' | 'processing' } | { state: 'payment', grant: NativeGroupShareGrant } | null> {
  const ids = await actorCustomerIds(actor)
  if (!ids.length)
    return null
  const group = await db.selectFrom('group_orders')
    .where('code', '=', code)
    .where('payment_mode', '=', 'split')
    .select(['id', 'status'])
    .executeTakeFirst() as { id: number, status: string } | undefined
  if (!group)
    return null
  const shares = await db.selectFrom('group_order_shares')
    .where('group_order_id', '=', Number(group.id))
    .select(['id', 'uuid', 'member_key', 'status', 'stripe_payment_intent_id'])
    .execute() as Array<{ id: number, uuid: string, member_key: string, status: string, stripe_payment_intent_id: string | null }>
  const share = shares.find(row => ids.some(id => row.member_key === `c${id}`))
  if (!share)
    return null
  const customerId = Number(String(share.member_key).slice(1))
  if (!Number.isSafeInteger(customerId) || customerId < 1)
    return null

  if (group.status === 'cancelled' || share.status === 'cancelled' || share.status === 'refunded')
    return { state: 'closed' }
  if (share.status === 'paid')
    return { state: 'complete' }
  if (share.status !== 'pending' || group.status !== 'locked')
    return { state: 'closed' }

  let shareUuid = String(share.uuid)
  if (share.stripe_payment_intent_id) {
    const reconciled = await prepareGroupCard(code, shareUuid, { customerId }, provider, 'resume', checkDestination)
    if (reconciled.ok) {
      if (reconciled.state === 'paid')
        return { state: 'complete' }
      if (reconciled.state === 'processing')
        return { state: 'processing' }
      if (reconciled.state === 'canceled') {
        const refreshed = await db.selectFrom('group_order_shares')
          .where('id', '=', Number(share.id))
          .select(['uuid', 'status'])
          .executeTakeFirst() as { uuid: string, status: string } | undefined
        if (!refreshed || refreshed.status !== 'pending')
          return { state: 'closed' }
        shareUuid = String(refreshed.uuid)
      }
    }
    else if (reconciled.status === 409) {
      return { state: 'closed' }
    }
  }
  if (!await groupPaymentOpen(code))
    return { state: 'closed' }

  return {
    state: 'payment',
    grant: { kind: 'group_share', groupCode: code, shareUuid, customerId },
  }
}

/**
 * Prepare Stripe Elements setup for a scoped native group-share handoff grant
 * using the existing group card settlement service.
 */
export async function nativeGroupCardSetup(
  grant: NativeGroupShareGrant,
  provider: GroupCardProvider = stripeGroupCard,
  checkDestination = destinationIsReady,
): Promise<PaymentSetup | null> {
  const card = await prepareGroupCard(grant.groupCode, grant.shareUuid, { customerId: grant.customerId }, provider, 'resume', checkDestination)
  if (!card.ok) {
    if (card.status === 403 || card.status === 404)
      return null
    return { configured: false, publishableKey: '', reason: card.reason }
  }
  if (card.state === 'paid')
    return { configured: false, publishableKey: '', paid: true, amountCents: card.amountCents, currency: card.currency }
  if (card.state === 'processing')
    return { configured: false, publishableKey: '', processing: true }
  if (card.state === 'canceled')
    return { configured: false, publishableKey: '', reason: 'This payment is no longer available.' }

  const keys = sandboxKeys()
  if ('reason' in keys)
    return { configured: false, publishableKey: '', reason: keys.reason, amountCents: card.amountCents, currency: card.currency }
  return {
    configured: true,
    publishableKey: keys.publishable,
    clientSecret: card.clientSecret,
    amountCents: card.amountCents,
    currency: card.currency,
  }
}

export async function markGroupSharePaid(
  code: string,
  shareUuid: string,
  paymentIntentId: string | undefined,
  actor: SplitActor,
  verifyPaymentIntent?: (intentId: string) => Promise<VerifiedGroupPaymentIntent | null>,
): Promise<SplitResult> {
  const group = await db.selectFrom('group_orders')
    .where('code', '=', code)
    .select(['id', 'customer_id'])
    .executeTakeFirst() as { id: number, customer_id: number } | undefined
  if (!group)
    return { ok: false, status: 404, reason: 'Group order not found.' }

  const cleanIntent = paymentIntentId ? String(paymentIntentId).trim() : ''
  const sharePreview = await db.selectFrom('group_order_shares')
    .where('uuid', '=', shareUuid)
    .where('group_order_id', '=', Number(group.id))
    .select(['id', 'member_key', 'amount_cents', 'currency', 'status', 'stripe_payment_intent_id'])
    .executeTakeFirst() as { id: number, member_key?: string, amount_cents: number, currency: string, status: string, stripe_payment_intent_id: string | null } | undefined
  if (!sharePreview)
    return { ok: false, status: 404, reason: 'Group share not found.' }

  const actorIds = await actorCustomerIds(actor)
  const isHost = actorIds.includes(Number(group.customer_id))
  const isShareMember = actorIds.some(id => `c${id}` === sharePreview.member_key)
  if (!isHost && !isShareMember)
    return { ok: false, status: 403, reason: 'Only the host or share participant can settle this share.' }

  if (!/^pi_[a-zA-Z0-9_]+$/.test(cleanIntent))
    return { ok: false, status: 422, reason: 'A verified Stripe PaymentIntent is required to mark this share paid.' }

  if (sharePreview.stripe_payment_intent_id && sharePreview.stripe_payment_intent_id !== cleanIntent)
    return { ok: false, status: 409, reason: 'This share already has a different card payment.' }

  const verified = await (verifyPaymentIntent ?? retrieveStripePaymentIntent)(cleanIntent)
  if (!verified || verified.id !== cleanIntent || verified.livemode !== false || verified.status !== 'succeeded')
    return { ok: false, status: 422, reason: 'The Stripe sandbox payment has not succeeded.' }
  if (verified.amount !== Number(sharePreview.amount_cents) || verified.amountReceived !== verified.amount
    || verified.currency.toLowerCase() !== sharePreview.currency.toLowerCase())
    return { ok: false, status: 422, reason: 'The Stripe payment amount or currency does not match this share.' }
  if (verified.metadata?.groupShareUuid !== shareUuid || verified.metadata.groupOrderId !== String(group.id))
    return { ok: false, status: 422, reason: 'The Stripe payment does not belong to this group share.' }

  return db.transaction(async (): Promise<SplitResult> => {
    // The host may have reopened the basket while Stripe was answering.
    const active = await db.selectFrom('group_orders').where('id', '=', Number(group.id))
      .where('status', '=', 'locked').where('payment_mode', '=', 'split').select(['id']).executeTakeFirst()
    if (!active || (!sharePreview.stripe_payment_intent_id && !await groupPaymentOpen(code)))
      return { ok: false, status: 409, reason: 'This split is no longer active.' }
    const share = await db.selectFrom('group_order_shares')
      .where('uuid', '=', shareUuid)
      .where('group_order_id', '=', Number(group.id))
      .select(['id', 'status', 'stripe_payment_intent_id'])
      .executeTakeFirst() as { id: number, status: string, stripe_payment_intent_id: string | null } | undefined
    if (!share)
      return { ok: false, status: 404, reason: 'Group share not found.' }
    if (share.status !== 'pending')
      return { ok: false, status: 409, reason: 'This share has already been settled.' }

    if (share.stripe_payment_intent_id !== sharePreview.stripe_payment_intent_id)
      return { ok: false, status: 409, reason: 'The card payment changed. Refresh this share.' }
    const reused = await db.selectFrom('group_order_shares')
      .where('stripe_payment_intent_id', '=', cleanIntent)
      .where('id', '!=', Number(share.id))
      .select(['id'])
      .executeTakeFirst()
    if (reused)
      return { ok: false, status: 409, reason: 'That payment has already been applied to another group share.' }

    const now = new Date().toISOString()
    await db.updateTable('group_order_shares')
      .set({
        status: 'paid',
        stripe_payment_intent_id: cleanIntent,
        paid_at: now,
        updated_at: now,
      } as never)
      .where('id', '=', Number(share.id))
      .where('status', '=', 'pending')
      .execute()

    return { ok: true, summary: (await groupSplitSummary(code))! }
  }, sqliteWriteOptions())
}
