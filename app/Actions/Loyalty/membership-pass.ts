import type { Stripe } from '@stacksjs/payments'
import { config } from '@stacksjs/config'
import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { log } from '@stacksjs/logging'
import { getMarketplaceConfig } from '../Config/marketplace'
import { shareBillingConfigured } from '../Csa/billing'
import { t } from '../Locale/translate'
import { isExpectedStripeMode, isStripeCheckoutSessionId, stripeMode } from '../Payment/stripe-mode'

/**
 * The Local Co-op Membership Pass: a monthly Stripe subscription that waives
 * Tipami's own fees on eligible orders.
 *
 * A pass is only ever switched on by Stripe. The buyer starts a subscription
 * Checkout Session that Tipami creates for their account, and the pass becomes
 * active when Stripe confirms it, either on the buyer's return
 * (`confirmMembershipCheckout`) or through the signed subscription webhook
 * (`syncMembershipSubscription`), whichever comes first. Nothing the buyer
 * sends names a subscription: the Checkout Session is looked up from the pass
 * row Tipami saved for that account, and the subscription and Stripe customer
 * it produced are recorded against that row and no other. Renewals move the
 * period end forward, and a subscription that lapses or is cancelled takes the
 * pass with it.
 *
 * The one exception is an explicit demo: `TIPAMI_ALLOW_DEMO_PASS=true` hands
 * out a free 30-day pass, and only while Stripe runs in test mode.
 */

export interface MembershipPassView {
  active: boolean
  planCode: string
  monthlyCents: number
  currency: string
  waiveServiceFee: boolean
  waivePriorityFee: boolean
  currentPeriodEnd: string | null
}

export type MembershipPassBilling = 'subscription' | 'demo'

const DEMO_PASS_DAYS = 30
const CHECKOUT_LIFETIME_SECONDS = 60 * 60
/** How long a request may still be opening the checkout of a pass it reserved. */
const RESERVATION_MS = 60_000

/** How this deployment sells the pass, or null when it cannot be bought at all. */
export function membershipPassBilling(): MembershipPassBilling | null {
  if (env.TIPAMI_ALLOW_DEMO_PASS === true && stripeMode() === 'test')
    return 'demo'
  // Subscriptions confirm through the signed subscription endpoint the farm
  // shares use, so the pass is sold when that endpoint is configured.
  if (shareBillingConfigured())
    return 'subscription'
  return null
}

type PassRow = Record<string, unknown>

/** Stripe subscription states that can never bill again. */
const ENDED = new Set<string>(['canceled', 'incomplete_expired'])

/** The pass that applies to this account at this instant, or null. A missing or unreadable period end never counts as current. */
export async function activePass(userId: number | null | undefined, at: number): Promise<MembershipPassView | null> {
  if (!userId)
    return null
  const rows = await db.selectFrom('membership_passes')
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .selectAll()
    .orderBy('id', 'desc')
    .execute() as PassRow[]
  for (const row of rows) {
    const view = passView(row, at)
    if (view)
      return view
  }
  return null
}

function passView(row: PassRow, at: number): MembershipPassView | null {
  const end = parseSqlDateTime(row.current_period_end)
  if (String(row.status) !== 'active' || !end || end.valueOf() <= at)
    return null
  return {
    active: true,
    planCode: String(row.plan_code ?? 'local_coop_monthly'),
    monthlyCents: Number(row.monthly_cents ?? 0),
    currency: String(row.currency ?? 'usd'),
    waiveServiceFee: Number(row.waive_service_fee) === 1,
    waivePriorityFee: Number(row.waive_priority_fee) === 1,
    currentPeriodEnd: end.toISOString(),
  }
}

/** The Stripe calls the pass makes, injectable so the rules can be tested without the network. */
export interface MembershipStripe {
  createCheckout: (params: Stripe.Checkout.SessionCreateParams, idempotencyKey: string) => Promise<Stripe.Checkout.Session>
  retrieveCheckout: (id: string) => Promise<Stripe.Checkout.Session>
  expireCheckout: (id: string) => Promise<Stripe.Checkout.Session>
  retrieveSubscription: (id: string) => Promise<Stripe.Subscription>
  cancelAtPeriodEnd: (id: string) => Promise<Stripe.Subscription>
  /** End it now. `credit` puts the unused part of a paid period on the customer's Stripe balance. */
  cancelNow: (id: string, credit: boolean) => Promise<Stripe.Subscription>
}

export async function stripeMembershipProvider(): Promise<MembershipStripe> {
  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  return {
    createCheckout: (params, key) => stripe.checkout.sessions.create(params, { idempotencyKey: stacksIdempotencyKey('tipami.membership.checkout', key) }),
    retrieveCheckout: id => stripe.checkout.sessions.retrieve(id),
    expireCheckout: id => stripe.checkout.sessions.expire(id),
    retrieveSubscription: id => stripe.subscriptions.retrieve(id),
    cancelAtPeriodEnd: id => stripe.subscriptions.update(id, { cancel_at_period_end: true }),
    cancelNow: (id, credit) => stripe.subscriptions.cancel(id, credit ? { prorate: true, invoice_now: true } : {}),
  }
}

type PassResult =
  | { ok: true, pass: MembershipPassView }
  | { ok: true, checkoutUrl: string }
  | { ok: false, status: 402 | 409 | 422 | 502 | 503, reason: string }

function failure(status: 402 | 409 | 422 | 502 | 503, key: string): { ok: false, status: 402 | 409 | 422 | 502 | 503, reason: string } {
  return { ok: false, status, reason: t(`membership_pass.${key}`) }
}

async function passPlan(currency: string) {
  const cfg = await getMarketplaceConfig()
  const normalized = currency.toLowerCase() === 'eur' ? 'eur' : 'usd'
  return {
    currency: normalized,
    planCode: cfg.membershipPass.planCode || 'local_coop_monthly',
    monthlyCents: Number(cfg.membershipPass.monthlyCents[normalized] ?? (normalized === 'eur' ? 699 : 799)),
  }
}

/**
 * Start (or resume) buying a pass. Returns the pass when the account already
 * has one, a Stripe Checkout URL to pay at otherwise, or the demo pass when
 * the deployment explicitly gives those away.
 */
export async function activateMembershipPass(
  userId: number,
  input: { currency?: string, returnPath?: string, locale?: string },
  stripe?: MembershipStripe,
  now = Date.now(),
): Promise<PassResult> {
  const current = await activePass(userId, now)
  if (current)
    return { ok: true, pass: current }

  const billing = membershipPassBilling()
  if (!billing)
    return failure(503, 'unavailable')

  const plan = await passPlan(String(input.currency ?? 'usd'))
  if (billing === 'demo')
    return await grantDemoPass(userId, plan, now)

  if (!Number.isSafeInteger(plan.monthlyCents) || plan.monthlyCents < 50)
    return failure(503, 'unavailable')

  const provider = stripe ?? await stripeMembershipProvider()
  try {
    // A suspended pass may still have a payment Stripe is retrying. Settle it
    // first, or its recovery would bill the buyer beside the pass they buy now.
    await endSuspendedPasses(userId, provider, now)
    const recovered = await activePass(userId, now)
    if (recovered)
      return { ok: true, pass: recovered }

    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await reserveCheckout(userId, plan, now)
      const reference = String(row.uuid)
      const session = row.stripe_checkout_id
        ? await provider.retrieveCheckout(String(row.stripe_checkout_id))
        : await createPassCheckout(provider, checkoutParams(reference, userId, plan, row, input), row, now)

      if (!isExpectedStripeMode(session) || session.mode !== 'subscription' || session.client_reference_id !== reference)
        break
      if (session.status === 'complete')
        return await confirmMembershipCheckout(userId, session.id, provider, now)
      if (session.status === 'expired' || session.status !== 'open' || !session.url) {
        await db.updateTable('membership_passes').set({ status: 'expired', updated_at: sqlNow(now) } as never)
          .where('id', '=', Number(row.id)).where('status', '=', 'pending').execute()
        continue
      }
      await db.updateTable('membership_passes').set({ stripe_checkout_id: session.id } as never)
        .where('id', '=', Number(row.id)).where('status', '=', 'pending').execute()
      return { ok: true, checkoutUrl: session.url }
    }
  }
  catch (error) {
    log.error('Co-op Pass checkout could not be started', { userId, error })
    return failure(502, 'checkout_failed')
  }
  return failure(409, 'checkout_failed')
}

/**
 * Stripe answers a repeated idempotency key with its first answer, errors
 * included, so a pass whose checkout failed is given up and the next try
 * reserves a new one. An idempotency error means another request is opening
 * this same pass, and that one is left alone.
 */
async function createPassCheckout(provider: MembershipStripe, params: Stripe.Checkout.SessionCreateParams, row: PassRow, now: number): Promise<Stripe.Checkout.Session> {
  try {
    return await provider.createCheckout(params, String(row.uuid))
  }
  catch (error) {
    if ((error as { type?: string }).type !== 'StripeIdempotencyError') {
      await db.updateTable('membership_passes').set({ status: 'expired', updated_at: sqlNow(now) } as never)
        .where('id', '=', Number(row.id)).where('status', '=', 'pending').where('stripe_checkout_id', 'is', null).execute()
    }
    throw error
  }
}

/** Bring suspended passes up to date with Stripe, and end the subscriptions still waiting for a payment. */
async function endSuspendedPasses(userId: number, provider: MembershipStripe, now: number): Promise<void> {
  const rows = await db.selectFrom('membership_passes').select('stripe_subscription_id')
    .where('user_id', '=', userId).where('status', '=', 'suspended').where('stripe_subscription_id', 'is not', null)
    .execute() as Array<{ stripe_subscription_id: string }>
  for (const row of rows) {
    const subscription = await provider.retrieveSubscription(row.stripe_subscription_id)
    if (await syncMembershipSubscription(subscription, now, provider) === 'inactive' && !ENDED.has(subscription.status))
      await syncMembershipSubscription(await provider.cancelNow(subscription.id, false), now, provider)
  }
}

async function reserveCheckout(userId: number, plan: { currency: string, planCode: string, monthlyCents: number }, now: number): Promise<PassRow> {
  return await db.transaction(async () => {
    const pending = await db.selectFrom('membership_passes').selectAll()
      .where('user_id', '=', userId).where('status', '=', 'pending')
      .orderBy('id', 'desc').executeTakeFirst() as PassRow | undefined
    if (pending && pending.currency === plan.currency && Number(pending.monthly_cents) === plan.monthlyCents
      && (pending.stripe_checkout_id || Number(parseSqlDateTime(pending.created_at)?.valueOf() ?? 0) > now - RESERVATION_MS))
      return pending
    if (pending) {
      await db.updateTable('membership_passes').set({ status: 'expired', updated_at: sqlNow(now) } as never)
        .where('id', '=', Number(pending.id)).execute()
    }
    const customer = await db.selectFrom('membership_passes').select(['stripe_customer_id'])
      .where('user_id', '=', userId).where('stripe_customer_id', 'is not', null)
      .orderBy('id', 'desc').executeTakeFirst() as { stripe_customer_id: string | null } | undefined
    return await db.insertInto('membership_passes').values({
      uuid: crypto.randomUUID(),
      user_id: userId,
      status: 'pending',
      plan_code: plan.planCode,
      currency: plan.currency,
      monthly_cents: plan.monthlyCents,
      waive_service_fee: 1,
      waive_priority_fee: 1,
      stripe_customer_id: customer?.stripe_customer_id ?? null,
      created_at: sqlNow(now),
      updated_at: sqlNow(now),
    } as never).returningAll().executeTakeFirstOrThrow() as PassRow
  }, sqliteWriteOptions())
}

function checkoutParams(
  reference: string,
  userId: number,
  plan: { currency: string, monthlyCents: number },
  row: PassRow,
  input: { returnPath?: string, locale?: string },
): Stripe.Checkout.SessionCreateParams {
  const baseUrl = String(config.app.url)
  const origin = new URL(/^https?:\/\//.test(baseUrl) ? baseUrl : `https://${baseUrl}`).origin
  const back = safeReturnPath(input.returnPath, input.locale)
  const join = back.includes('?') ? '&' : '?'
  const metadata = { tipamiMembershipPass: reference, tipamiUser: String(userId) }
  return {
    mode: 'subscription',
    client_reference_id: reference,
    metadata,
    subscription_data: { metadata },
    ...(row.stripe_customer_id ? { customer: String(row.stripe_customer_id) } : {}),
    // From the reservation, so that a repeated request sends the same thing.
    expires_at: Math.floor(Number(parseSqlDateTime(row.created_at)?.valueOf()) / 1000) + CHECKOUT_LIFETIME_SECONDS,
    success_url: `${origin}${back}${join}membership={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}${back}`,
    line_items: [{
      quantity: 1,
      price_data: {
        product_data: { name: 'Tipami Co-op Pass' },
        currency: plan.currency,
        unit_amount: plan.monthlyCents,
        recurring: { interval: 'month', interval_count: 1 },
      },
    }],
  }
}

/** A same-site path to come back to after Stripe, never another origin. */
function safeReturnPath(path: string | undefined, locale: string | undefined): string {
  const value = String(path ?? '')
  if (/^\/(?!\/)[\w\-./~%]{0,200}$/.test(value) && !value.includes('..'))
    return value
  return locale === 'de' || locale === 'nl' ? `/${locale}/account` : '/account'
}

/** Switch the pass on after the buyer returns from a Checkout Session Tipami opened for them. */
export async function confirmMembershipCheckout(
  userId: number,
  checkoutSessionId: string,
  stripe?: MembershipStripe,
  now = Date.now(),
): Promise<PassResult> {
  if (!isStripeCheckoutSessionId(checkoutSessionId))
    return failure(422, 'not_confirmed')
  const row = await db.selectFrom('membership_passes').selectAll()
    .where('user_id', '=', userId).where('stripe_checkout_id', '=', checkoutSessionId)
    .executeTakeFirst() as PassRow | undefined
  if (!row)
    return failure(422, 'not_confirmed')

  const provider = stripe ?? await stripeMembershipProvider()
  try {
    const session = await provider.retrieveCheckout(checkoutSessionId)
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id
    if (!isExpectedStripeMode(session) || session.mode !== 'subscription' || session.client_reference_id !== String(row.uuid)
      || session.status !== 'complete' || session.payment_status !== 'paid' || !subscriptionId)
      return failure(402, 'not_confirmed')
    const synced = await syncMembershipSubscription(await provider.retrieveSubscription(subscriptionId), now, provider)
    if (synced !== 'active')
      return synced === 'conflict' ? failure(409, 'subscription_taken') : failure(402, 'not_confirmed')
  }
  catch (error) {
    log.error('Co-op Pass checkout could not be confirmed', { userId, checkoutSessionId, error })
    return failure(502, 'not_confirmed')
  }

  const pass = await activePass(userId, now)
  return pass ? { ok: true, pass } : failure(402, 'not_confirmed')
}

/**
 * Bring a pass in line with its Stripe subscription. Called on the buyer's
 * return and from the signed subscription webhook with a freshly retrieved
 * subscription, so events arriving out of order cannot roll a pass back.
 *
 * An account pays for one pass. When two of its subscriptions are live, the
 * newer pass stays and the older one is ended at Stripe with its unused days
 * credited. A pass is only marked cancelled once Stripe has ended it, so a
 * call that fails is repeated by the next event.
 */
export async function syncMembershipSubscription(
  subscription: Stripe.Subscription,
  now = Date.now(),
  stripe?: MembershipStripe,
): Promise<'active' | 'inactive' | 'ignored' | 'conflict'> {
  const outcome = await recordMembershipSubscription(subscription, now)
  if (typeof outcome === 'string')
    return outcome

  const live = await db.selectFrom('membership_passes').select(['id', 'uuid', 'stripe_subscription_id'])
    .where('user_id', '=', outcome.userId).where('status', '=', 'active').where('stripe_subscription_id', 'is not', null)
    .orderBy('id', 'desc').execute() as Array<{ id: number, uuid: string, stripe_subscription_id: string }>
  const [current, ...replaced] = live
  for (const pass of replaced) {
    const provider = stripe ?? await stripeMembershipProvider()
    try {
      await provider.cancelNow(pass.stripe_subscription_id, true)
    }
    catch (error) {
      // One Stripe no longer has bills nobody.
      if (!isMissing(error))
        throw error
    }
    await db.updateTable('membership_passes').set({ status: 'cancelled', updated_at: sqlNow(now) } as never)
      .where('id', '=', Number(pass.id)).execute()
  }
  return current?.stripe_subscription_id === subscription.id ? 'active' : 'inactive'
}

/**
 * Ask Stripe about every subscription whose paid period ended without word of
 * its renewal. The pass gives no benefits meanwhile, but only Stripe knows
 * whether the subscription renewed, is retrying a card or has ended: a pass
 * written off here would go on being billed with nothing left to cancel it by.
 */
export async function syncOverduePasses(now = Date.now(), stripe?: MembershipStripe): Promise<{ synced: number, unresolved: number }> {
  const overdue = await db.unsafe(`
    SELECT id, stripe_subscription_id AS subscriptionId FROM membership_passes
    WHERE status = 'active' AND stripe_subscription_id IS NOT NULL
      AND (current_period_end IS NULL OR julianday(current_period_end) IS NULL OR julianday(current_period_end) < julianday(?))
    ORDER BY julianday(updated_at) LIMIT 20
  `, [sqlNow(now)]).execute() as Array<{ id: number, subscriptionId: string }>
  if (!overdue.length || (!stripe && !shareBillingConfigured()))
    return { synced: 0, unresolved: 0 }

  const provider = stripe ?? await stripeMembershipProvider()
  let synced = 0
  let unresolved = 0
  for (const pass of overdue) {
    // Moved to the back of the line first, so one that keeps failing holds up no other.
    await db.updateTable('membership_passes').set({ updated_at: sqlNow(now) } as never).where('id', '=', pass.id).execute()
    try {
      const subscription = await provider.retrieveSubscription(pass.subscriptionId).catch((error) => {
        if (isMissing(error))
          return null
        throw error
      })
      if (subscription) {
        await syncMembershipSubscription(subscription, now, provider)
      }
      else {
        await db.updateTable('membership_passes').set({ status: 'expired' } as never)
          .where('id', '=', pass.id).where('status', '=', 'active').execute()
      }
      synced++
    }
    catch (error) {
      unresolved++
      log.warn('An overdue Co-op Pass could not be checked with Stripe', { passId: pass.id, error })
    }
  }
  return { synced, unresolved }
}

const isMissing = (error: unknown) => (error as { code?: string }).code === 'resource_missing'

/** Write what Stripe says about one subscription to its pass. An object means the pass is live. */
async function recordMembershipSubscription(
  subscription: Stripe.Subscription,
  now: number,
): Promise<'inactive' | 'ignored' | 'conflict' | { userId: number }> {
  const reference = subscription.metadata?.tipamiMembershipPass
  if (!reference || !isExpectedStripeMode(subscription) || !/^sub_[A-Za-z0-9_]+$/.test(subscription.id))
    return 'ignored'
  const customerId = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id
  if (!customerId)
    return 'ignored'

  return await db.transaction(async () => {
    const row = await db.selectFrom('membership_passes').selectAll()
      .where('uuid', '=', reference).executeTakeFirst() as PassRow | undefined
    if (!row || String(subscription.metadata?.tipamiUser ?? '') !== String(row.user_id))
      return 'ignored'
    // The subscription and the Stripe customer are bound to the first pass
    // that sees them and never move to another account.
    if ((row.stripe_subscription_id && row.stripe_subscription_id !== subscription.id)
      || (row.stripe_customer_id && row.stripe_customer_id !== customerId))
      return 'conflict'
    const claimed = await db.selectFrom('membership_passes').select('id')
      .where('stripe_subscription_id', '=', subscription.id).where('id', '!=', Number(row.id)).executeTakeFirst()
    const foreignCustomer = await db.selectFrom('membership_passes').select('id')
      .where('stripe_customer_id', '=', customerId).where('user_id', '!=', Number(row.user_id)).executeTakeFirst()
    if (claimed || foreignCustomer)
      return 'conflict'

    const periodEnd = subscriptionPeriodEnd(subscription)
    const live = (subscription.status === 'active' || subscription.status === 'trialing') && periodEnd != null && periodEnd > now
    const status = live
      ? 'active'
      : ENDED.has(subscription.status) ? 'cancelled' : 'suspended'

    await db.updateTable('membership_passes').set({
      status,
      stripe_subscription_id: subscription.id,
      stripe_customer_id: customerId,
      ...(periodEnd != null ? { current_period_end: new Date(periodEnd).toISOString() } : {}),
      cancel_at_period_end: subscription.cancel_at_period_end || subscription.cancel_at != null ? 1 : 0,
      updated_at: sqlNow(now),
    } as never).where('id', '=', Number(row.id)).execute()

    if (live) {
      // A demo pass or an unfinished checkout has nothing at Stripe to end.
      await db.updateTable('membership_passes').set({ status: 'cancelled', updated_at: sqlNow(now) } as never)
        .where('user_id', '=', Number(row.user_id)).where('id', '!=', Number(row.id))
        .where('status', 'in', ['active', 'pending']).where('stripe_subscription_id', 'is', null).execute()
    }
    return live ? { userId: Number(row.user_id) } : 'inactive'
  }, sqliteWriteOptions())
}

/** The end of the period the subscription has been paid for, from its items (where Stripe keeps it). */
function subscriptionPeriodEnd(subscription: Stripe.Subscription): number | null {
  const ends = (subscription.items?.data ?? []).map(item => Number(item.current_period_end)).filter(end => Number.isFinite(end) && end > 0)
  return ends.length ? Math.min(...ends) * 1000 : null
}

async function grantDemoPass(userId: number, plan: { currency: string, planCode: string, monthlyCents: number }, now: number): Promise<PassResult> {
  const periodEnd = new Date(now + DEMO_PASS_DAYS * 86_400_000)
  await db.transaction(async () => {
    if (await activePass(userId, now))
      return
    await db.insertInto('membership_passes').values({
      uuid: crypto.randomUUID(),
      user_id: userId,
      status: 'active',
      plan_code: plan.planCode,
      currency: plan.currency,
      monthly_cents: plan.monthlyCents,
      waive_service_fee: 1,
      waive_priority_fee: 1,
      current_period_end: periodEnd.toISOString(),
      created_at: sqlNow(now),
      updated_at: sqlNow(now),
    } as never).execute()
  }, sqliteWriteOptions())
  const pass = await activePass(userId, now)
  return pass ? { ok: true, pass } : failure(503, 'unavailable')
}

/**
 * Stop the pass. A paid pass is cancelled at Stripe at the end of the period
 * already paid for, and keeps its benefits until then; the subscription
 * webhook ends it. A pass whose payment failed ends at once, so Stripe stops
 * trying to collect it, and so does a demo pass.
 */
export async function cancelMembershipPass(
  userId: number,
  stripe?: MembershipStripe,
  now = Date.now(),
): Promise<{ ok: true, endsAt: string | null } | { ok: false, status: 502, reason: string }> {
  const rows = await db.selectFrom('membership_passes').selectAll()
    .where('user_id', '=', userId).where('status', 'in', ['active', 'pending', 'suspended'])
    .execute() as PassRow[]
  let endsAt: string | null = null
  for (const row of rows) {
    const subscriptionId = row.stripe_subscription_id ? String(row.stripe_subscription_id) : ''
    if (subscriptionId && String(row.status) !== 'pending') {
      try {
        const provider = stripe ?? await stripeMembershipProvider()
        if (String(row.status) === 'suspended') {
          await syncMembershipSubscription(await provider.cancelNow(subscriptionId, false), now, provider)
          continue
        }
        const updated = await provider.cancelAtPeriodEnd(subscriptionId)
        await syncMembershipSubscription(updated, now, provider)
        endsAt = passView({ ...row, status: 'active' }, now)?.currentPeriodEnd ?? endsAt
      }
      catch (error) {
        log.error('Co-op Pass subscription could not be cancelled at Stripe', { userId, subscriptionId, error })
        return { ok: false, status: 502, reason: t('membership_pass.cancel_failed') }
      }
      continue
    }
    await db.updateTable('membership_passes').set({ status: 'cancelled', updated_at: sqlNow(now) } as never)
      .where('id', '=', Number(row.id)).execute()
  }
  return { ok: true, endsAt }
}

/**
 * End the pass at once, for an account that is being deleted: there is nobody
 * left to use the rest of it. False when Stripe could not be told.
 */
export async function endMembershipPassNow(userId: number, stripe?: MembershipStripe, now = Date.now()): Promise<boolean> {
  const rows = await db.selectFrom('membership_passes').selectAll()
    .where('user_id', '=', userId).where('status', 'in', ['active', 'pending', 'suspended'])
    .execute() as PassRow[]
  for (const row of rows) {
    if (row.stripe_subscription_id) {
      try {
        const provider = stripe ?? await stripeMembershipProvider()
        const subscription = await provider.retrieveSubscription(String(row.stripe_subscription_id))
        if (subscription.status !== 'canceled')
          await provider.cancelNow(String(row.stripe_subscription_id), false)
      }
      catch (error) {
        log.error('Co-op Pass subscription could not be ended at Stripe', { userId, subscriptionId: row.stripe_subscription_id, error })
        return false
      }
    }
    await db.updateTable('membership_passes').set({ status: 'cancelled', updated_at: sqlNow(now) } as never)
      .where('id', '=', Number(row.id)).execute()
  }
  return true
}

function sqlNow(now: number): string {
  return new Date(now).toISOString()
}
