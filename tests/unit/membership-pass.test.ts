import type { Stripe } from '@stacksjs/payments'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { config } from '@stacksjs/config'
import type { MembershipStripe } from '../../app/Actions/Loyalty/membership-pass'
import { activateMembershipPass, activePass, cancelMembershipPass, confirmMembershipCheckout, membershipPassBilling, syncMembershipSubscription, syncOverduePasses } from '../../app/Actions/Loyalty/membership-pass'
import { runMarketplaceHousekeeping } from '../../app/Actions/Maintenance/housekeeping'
import { membershipOffer, membershipSummary } from '../../app/Actions/Loyalty/membership-summary'
import { receiveShareBillingWebhook } from '../../app/Actions/Csa/billing'
import { assertDatabaseHas, refreshDatabase } from '../support/database'

/**
 * A Co-op Pass is a Stripe subscription. Only Stripe switches it on, only for
 * the account whose checkout paid for it, and a lapsed or cancelled
 * subscription takes it away again.
 */

const database = refreshDatabase()
const now = Date.parse('2026-12-20T12:00:00Z')
const periodEnd = Math.floor(Date.parse('2027-01-20T12:00:00Z') / 1000)
const webhookSecret = 'whsec_membershippassfixture'
const saved = { env: { ...process.env } }
let stripeKeys: { secretKey?: string, publishableKey?: string }

beforeEach(() => {
  const stripe = config.payment.stripe!
  stripeKeys = { secretKey: stripe.secretKey, publishableKey: stripe.publishableKey }
  Object.assign(stripe, { secretKey: 'sk_test_membershippass', publishableKey: 'pk_test_membershippass' })
  process.env.STRIPE_CSA_WEBHOOK_SECRET = webhookSecret
  delete process.env.TIPAMI_ALLOW_DEMO_PASS
  delete process.env.TIPAMI_STRIPE_MODE
})

afterEach(() => {
  Object.assign(config.payment.stripe!, stripeKeys)
  for (const key of ['STRIPE_CSA_WEBHOOK_SECRET', 'TIPAMI_ALLOW_DEMO_PASS', 'TIPAMI_STRIPE_MODE']) {
    if (saved.env[key] === undefined)
      delete process.env[key]
    else
      process.env[key] = saved.env[key]
  }
})

function seedUser(email = `${crypto.randomUUID()}@tipami.test`): number {
  return database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Member', email, password: 'unused' }])[0]!
}

function subscription(fields: Partial<Stripe.Subscription> & { metadata: Record<string, string> }): Stripe.Subscription {
  return {
    id: 'sub_coop1',
    object: 'subscription',
    livemode: false,
    status: 'active',
    customer: 'cus_member1',
    items: { object: 'list', data: [{ current_period_end: periodEnd }], has_more: false, url: '' },
    ...fields,
  } as unknown as Stripe.Subscription
}

/** A Stripe stand-in that remembers the sessions it opened. */
function fakeStripe(overrides: Partial<MembershipStripe> = {}) {
  const sessions = new Map<string, Stripe.Checkout.Session>()
  const created: Stripe.Checkout.SessionCreateParams[] = []
  const subscriptions = new Map<string, Stripe.Subscription>()
  const ended: Array<{ id: string, credit: boolean }> = []
  const provider: MembershipStripe = {
    createCheckout: async (params) => {
      created.push(params)
      const id = `cs_test_coop${created.length}`
      const session = { id, object: 'checkout.session', livemode: false, mode: 'subscription', status: 'open', payment_status: 'unpaid',
        client_reference_id: params.client_reference_id, url: `https://checkout.stripe.com/c/pay/${id}`, subscription: null, metadata: params.metadata } as unknown as Stripe.Checkout.Session
      sessions.set(id, session)
      return session
    },
    retrieveCheckout: async id => sessions.get(id)!,
    retrieveSubscription: async id => subscriptions.get(id)!,
    cancelAtPeriodEnd: async (id) => {
      const current = subscriptions.get(id)!
      const updated = { ...current, cancel_at_period_end: true } as Stripe.Subscription
      subscriptions.set(id, updated)
      return updated
    },
    cancelNow: async (id, credit) => {
      ended.push({ id, credit })
      const updated = { ...subscriptions.get(id)!, status: 'canceled' } as Stripe.Subscription
      subscriptions.set(id, updated)
      return updated
    },
    ...overrides,
  }
  /** Stripe completes the checkout: the buyer paid and a subscription exists. */
  function pay(sessionId: string, subscriptionFields: Partial<Stripe.Subscription> = {}) {
    const session = sessions.get(sessionId)!
    const sub = subscription({ id: `sub_${sessionId.slice(-5)}`, metadata: session.metadata as Record<string, string>, ...subscriptionFields })
    subscriptions.set(sub.id, sub)
    sessions.set(sessionId, { ...session, status: 'complete', payment_status: 'paid', subscription: sub.id, url: null } as Stripe.Checkout.Session)
    return sub
  }
  return { provider, created, subscriptions, ended, pay }
}

describe('who can buy a pass', () => {
  test('nothing is on sale without Stripe and its subscription endpoint', async () => {
    delete process.env.STRIPE_CSA_WEBHOOK_SECRET
    const userId = seedUser()

    expect(membershipPassBilling()).toBeNull()
    expect(await activateMembershipPass(userId, { currency: 'usd' }, fakeStripe().provider, now)).toMatchObject({ ok: false, status: 503 })
    expect(database.connection().query('SELECT COUNT(*) AS passes FROM membership_passes').get()).toEqual({ passes: 0 })
  })

  test('the free demo pass needs the explicit flag and never runs beside live Stripe', async () => {
    process.env.TIPAMI_ALLOW_DEMO_PASS = 'true'
    const userId = seedUser()
    const granted = await activateMembershipPass(userId, { currency: 'eur' }, undefined, now)
    expect(granted).toMatchObject({ ok: true, pass: { active: true, currency: 'eur', currentPeriodEnd: '2027-01-19T12:00:00.000Z' } })
    expect(await activateMembershipPass(userId, { currency: 'usd' }, undefined, now)).toEqual(granted)

    process.env.TIPAMI_STRIPE_MODE = 'live'
    expect(membershipPassBilling()).not.toBe('demo')
  })
})

describe('paying for a pass', () => {
  test('opens a subscription checkout for the account and switches the pass on only once Stripe confirms it', async () => {
    const userId = seedUser()
    const stripe = fakeStripe()

    const started = await activateMembershipPass(userId, { currency: 'usd', returnPath: '/places/a-shop' }, stripe.provider, now)
    expect(started).toEqual({ ok: true, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_coop1' })
    expect(stripe.created[0]).toMatchObject({
      mode: 'subscription',
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: 799, recurring: { interval: 'month' } } }],
    })
    expect(stripe.created[0]!.success_url).toEndWith('/places/a-shop?membership={CHECKOUT_SESSION_ID}')
    expect(await activePass(userId, now)).toBeNull()

    // Asking again resumes the same checkout instead of opening a second one.
    expect(await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)).toEqual(started)
    expect(stripe.created).toHaveLength(1)

    expect(await confirmMembershipCheckout(userId, 'cs_test_coop1', stripe.provider, now)).toMatchObject({ ok: false, status: 402 })

    stripe.pay('cs_test_coop1')
    const confirmed = await confirmMembershipCheckout(userId, 'cs_test_coop1', stripe.provider, now)
    expect(confirmed).toMatchObject({ ok: true, pass: { active: true, currentPeriodEnd: '2027-01-20T12:00:00.000Z' } })
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'active', stripe_subscription_id: 'sub_coop1', stripe_customer_id: 'cus_member1' })
  })

  test('a failed attempt does not stop the next one, and one still opening is left alone', async () => {
    const userId = seedUser()
    const stripe = fakeStripe()
    const failing = (error: Error) => ({ ...stripe.provider, createCheckout: async () => { throw error } })
    expect(await activateMembershipPass(userId, { currency: 'usd' }, failing(new Error('Stripe is having a moment')), now)).toMatchObject({ ok: false })
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'expired' })

    const busy = Object.assign(new Error('Another request is using this key'), { type: 'StripeIdempotencyError' })
    expect(await activateMembershipPass(userId, { currency: 'usd' }, failing(busy), now)).toMatchObject({ ok: false })
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'pending' })

    // Reserved a minute ago and never opened: start over with a new reference.
    expect(await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now + 61_000)).toMatchObject({ ok: true })
    expect(stripe.created).toHaveLength(1)
  })

  test('another account cannot confirm the checkout or take over the subscription', async () => {
    const owner = seedUser()
    const stranger = seedUser()
    const stripe = fakeStripe()
    await activateMembershipPass(owner, { currency: 'usd' }, stripe.provider, now)
    const paid = stripe.pay('cs_test_coop1')

    expect(await confirmMembershipCheckout(stranger, 'cs_test_coop1', stripe.provider, now)).toMatchObject({ ok: false, status: 422 })
    expect(await activePass(stranger, now)).toBeNull()

    expect(await confirmMembershipCheckout(owner, 'cs_test_coop1', stripe.provider, now)).toMatchObject({ ok: true })

    // Once bound, neither the subscription nor its Stripe customer can back another account's pass.
    await activateMembershipPass(stranger, { currency: 'usd' }, stripe.provider, now)
    const strangerPass = { tipamiMembershipPass: String(stripe.created[1]!.client_reference_id), tipamiUser: String(stranger) }
    expect(await syncMembershipSubscription(subscription({ id: paid.id, customer: 'cus_stranger', metadata: strangerPass }), now)).toBe('conflict')
    expect(await syncMembershipSubscription(subscription({ id: 'sub_other', customer: 'cus_member1', metadata: strangerPass }), now)).toBe('conflict')
    // Metadata naming a different account than the pass row is not trusted either.
    expect(await syncMembershipSubscription(subscription({ id: 'sub_other', customer: 'cus_stranger', metadata: { ...strangerPass, tipamiUser: String(owner) } }), now)).toBe('ignored')
    expect(await activePass(stranger, now)).toBeNull()
  })
})

describe('keeping the pass in step with Stripe', () => {
  test('renewals extend it, a failed renewal suspends it and cancellation ends it', async () => {
    const userId = seedUser()
    const stripe = fakeStripe()
    await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)
    const paid = stripe.pay('cs_test_coop1')
    expect(await syncMembershipSubscription(paid, now)).toBe('active')

    const nextEnd = periodEnd + 31 * 86_400
    expect(await syncMembershipSubscription({ ...paid, items: { ...paid.items, data: [{ current_period_end: nextEnd }] } } as Stripe.Subscription, now)).toBe('active')
    expect((await activePass(userId, now))?.currentPeriodEnd).toBe(new Date(nextEnd * 1000).toISOString())

    expect(await syncMembershipSubscription({ ...paid, status: 'past_due' }, now)).toBe('inactive')
    expect(await activePass(userId, now)).toBeNull()
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'suspended' })

    expect(await syncMembershipSubscription({ ...paid, status: 'canceled' }, now)).toBe('inactive')
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'cancelled' })
  })

  test('the signed subscription webhook reads the subscription back and applies it', async () => {
    const userId = seedUser()
    const stripe = fakeStripe()
    await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)
    const paid = stripe.pay('cs_test_coop1')
    const { stripe: client } = await import('@stacksjs/payments')
    const retrieve = spyOn(client.subscriptions, 'retrieve').mockResolvedValue({ ...paid, status: 'canceled' } as never)

    try {
      // The event snapshot still says active; the subscription read back says cancelled.
      const payload = JSON.stringify({ id: 'evt_coop1', object: 'event', type: 'customer.subscription.updated', livemode: false, data: { object: paid } })
      const signature = await client.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
      const delivered = await receiveShareBillingWebhook(new Request('https://tipami.example.invalid/api/csa/billing/webhook', {
        method: 'POST', body: payload, headers: { 'stripe-signature': signature },
      }))
      expect(delivered.status).toBe(200)
      expect(retrieve).toHaveBeenCalledWith('sub_coop1')
      assertDatabaseHas('membership_passes', { user_id: userId, status: 'cancelled', stripe_subscription_id: 'sub_coop1' })
    }
    finally {
      retrieve.mockRestore()
    }
  })

  test('cancelling keeps the paid period and stops the subscription at Stripe', async () => {
    const userId = seedUser()
    const stripe = fakeStripe()
    await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)
    stripe.pay('cs_test_coop1')
    await confirmMembershipCheckout(userId, 'cs_test_coop1', stripe.provider, now)

    expect(await cancelMembershipPass(userId, stripe.provider, now)).toEqual({ ok: true, endsAt: '2027-01-20T12:00:00.000Z' })
    expect(stripe.subscriptions.get('sub_coop1')?.cancel_at_period_end).toBe(true)
    expect(await activePass(userId, now)).not.toBeNull()
    expect(await activePass(userId, periodEnd * 1000 + 1)).toBeNull()

    const failing = fakeStripe({ cancelAtPeriodEnd: async () => { throw new Error('Stripe is down') } })
    expect(await cancelMembershipPass(userId, failing.provider, now)).toMatchObject({ ok: false, status: 502 })
  })
})

describe('one account pays for one pass', () => {
  /** A member whose renewal failed: suspended here, still being retried by Stripe. */
  async function suspendedMember(overrides: Partial<MembershipStripe> = {}) {
    const userId = seedUser()
    const stripe = fakeStripe(overrides)
    await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)
    const first = stripe.pay('cs_test_coop1')
    await syncMembershipSubscription(first, now, stripe.provider)
    const pastDue = { ...first, status: 'past_due' } as Stripe.Subscription
    stripe.subscriptions.set(first.id, pastDue)
    await syncMembershipSubscription(pastDue, now, stripe.provider)
    return { userId, stripe, first }
  }

  test('buying again first ends the subscription Stripe is still trying to collect', async () => {
    const { userId, stripe, first } = await suspendedMember()
    expect(await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)).toMatchObject({ ok: true, checkoutUrl: expect.any(String) })
    expect(stripe.ended).toEqual([{ id: first.id, credit: false }])
    expect(stripe.subscriptions.get(first.id)?.status).toBe('canceled')
  })

  test('a payment that recovered in the meantime is the pass, not a second checkout', async () => {
    const { userId, stripe, first } = await suspendedMember()
    stripe.subscriptions.set(first.id, first)
    expect(await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)).toMatchObject({ ok: true, pass: { active: true } })
    expect(stripe.created).toHaveLength(1)
    expect(stripe.ended).toEqual([])
  })

  test('nothing new is sold while the old subscription cannot be ended', async () => {
    const { userId, stripe } = await suspendedMember({ cancelNow: async () => { throw new Error('Stripe is down') } })
    expect(await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)).toMatchObject({ ok: false, status: 502 })
    expect(stripe.created).toHaveLength(1)
  })

  /** Two live subscriptions, as left by the version that sold a second one. */
  async function doubled(overrides: Partial<MembershipStripe> = {}) {
    const { userId, stripe, first } = await suspendedMember(overrides)
    const reference = crypto.randomUUID()
    database.seed('membership_passes', [{ uuid: reference, user_id: userId, status: 'pending', plan_code: 'local_coop_monthly', currency: 'usd', monthly_cents: 799, stripe_customer_id: 'cus_member1' }])
    const second = subscription({ id: 'sub_second', metadata: { tipamiMembershipPass: reference, tipamiUser: String(userId) } })
    stripe.subscriptions.set(second.id, second)
    expect(await syncMembershipSubscription(second, now, stripe.provider)).toBe('active')
    stripe.subscriptions.set(first.id, first)
    return { userId, stripe, first, second }
  }

  test('an older subscription that recovers is ended at Stripe, with its unused days credited', async () => {
    const { userId, stripe, first } = await doubled()
    expect(await syncMembershipSubscription(first, now, stripe.provider)).toBe('inactive')
    expect(stripe.ended).toEqual([{ id: first.id, credit: true }])
    assertDatabaseHas('membership_passes', { user_id: userId, stripe_subscription_id: 'sub_second', status: 'active' })
    assertDatabaseHas('membership_passes', { user_id: userId, stripe_subscription_id: first.id, status: 'cancelled' })
    // The pass that is left can still be cancelled.
    expect(await cancelMembershipPass(userId, stripe.provider, now)).toMatchObject({ ok: true })
    expect(stripe.subscriptions.get('sub_second')?.cancel_at_period_end).toBe(true)
  })

  test('a failed call to end the older one is made again by the next event', async () => {
    let down = true
    const { userId, stripe, first, second } = await doubled({ cancelNow: async (id) => {
      if (down)
        throw new Error('Stripe is down')
      return { ...first, id, status: 'canceled' } as Stripe.Subscription
    } })
    await expect(syncMembershipSubscription(first, now, stripe.provider)).rejects.toThrow('Stripe is down')
    assertDatabaseHas('membership_passes', { user_id: userId, stripe_subscription_id: first.id, status: 'active' })
    down = false
    expect(await syncMembershipSubscription(second, now, stripe.provider)).toBe('active')
    assertDatabaseHas('membership_passes', { user_id: userId, stripe_subscription_id: first.id, status: 'cancelled' })
  })

  test('cancelling a pass whose payment failed stops the retries at once', async () => {
    const { userId, stripe, first } = await suspendedMember()
    expect(await cancelMembershipPass(userId, stripe.provider, now)).toEqual({ ok: true, endsAt: null })
    expect(stripe.ended).toEqual([{ id: first.id, credit: false }])
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'cancelled' })
  })
})

describe('a period that ends without word from Stripe', () => {
  const after = periodEnd * 1000 + 3600_000

  async function overdueMember() {
    const userId = seedUser()
    const stripe = fakeStripe()
    await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)
    const sub = stripe.pay('cs_test_coop1')
    await syncMembershipSubscription(sub, now, stripe.provider)
    return { userId, stripe, sub }
  }

  test('a renewal whose webhook was missed goes on, and can still be cancelled', async () => {
    const { userId, stripe, sub } = await overdueMember()
    await runMarketplaceHousekeeping(new Date(after))
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'active' })
    expect(await activePass(userId, after)).toBeNull()

    const renewed = { ...sub, items: { ...sub.items, data: [{ current_period_end: periodEnd + 30 * 86_400 }] } } as unknown as Stripe.Subscription
    stripe.subscriptions.set(sub.id, renewed)
    expect(await syncOverduePasses(after, stripe.provider)).toEqual({ synced: 1, unresolved: 0 })
    expect(await activePass(userId, after)).toMatchObject({ active: true })
    expect(await syncOverduePasses(after, stripe.provider)).toEqual({ synced: 0, unresolved: 0 })
    expect(await cancelMembershipPass(userId, stripe.provider, after)).toMatchObject({ ok: true })
    expect(stripe.subscriptions.get(sub.id)?.cancel_at_period_end).toBe(true)
  })

  test('one Stripe ended or no longer knows is closed, and an outage changes nothing', async () => {
    const { userId, stripe, sub } = await overdueMember()
    const retrieve = stripe.provider.retrieveSubscription
    stripe.provider.retrieveSubscription = async () => { throw new Error('Stripe is down') }
    expect(await syncOverduePasses(after, stripe.provider)).toEqual({ synced: 0, unresolved: 1 })
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'active' })
    stripe.provider.retrieveSubscription = retrieve
    stripe.subscriptions.set(sub.id, { ...sub, status: 'canceled' } as Stripe.Subscription)
    expect(await syncOverduePasses(after, stripe.provider)).toEqual({ synced: 1, unresolved: 0 })
    assertDatabaseHas('membership_passes', { user_id: userId, status: 'cancelled' })
  })

  test('an older pass Stripe has already forgotten does not take the live one with it', async () => {
    const { userId, stripe, sub } = await overdueMember()
    stripe.subscriptions.set(sub.id, { ...sub, items: { ...sub.items, data: [{ current_period_end: periodEnd + 30 * 86_400 }] } } as unknown as Stripe.Subscription)
    database.seed('membership_passes', [{ uuid: crypto.randomUUID(), user_id: userId, status: 'active', currency: 'usd', monthly_cents: 799, stripe_subscription_id: 'sub_forgotten', updated_at: '2027-12-31 00:00:00' }])
    // The live pass is the newer one.
    database.connection().run('UPDATE membership_passes SET id = id + 100 WHERE stripe_subscription_id <> \'sub_forgotten\'')
    stripe.provider.cancelNow = async () => { throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' }) }
    expect((await syncOverduePasses(after, stripe.provider)).unresolved).toBe(0)
    expect(await activePass(userId, after)).toMatchObject({ active: true })
    assertDatabaseHas('membership_passes', { stripe_subscription_id: 'sub_forgotten', status: 'cancelled' })
  })
})

describe('what the account page reads', () => {
  test('one plan by the month, in the currency asked for, and nothing where none is sold', async () => {
    const userId = seedUser()
    expect(await membershipSummary(userId, 'eur', now)).toEqual({
      offer: { billing: 'subscription', currency: 'eur', monthlyCents: 699, minOrderCents: 1500, serviceFeeDiscountPercent: 50 },
      pass: null,
    })
    delete process.env.STRIPE_CSA_WEBHOOK_SECRET
    expect(await membershipOffer('usd')).toBeNull()
  })

  test('follows a pass from its renewal date to its end date', async () => {
    const userId = seedUser()
    const stripe = fakeStripe()
    await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)
    // Not paid yet: there is no pass to show.
    expect((await membershipSummary(userId, 'usd', now)).pass).toBeNull()
    stripe.pay('cs_test_coop1')
    await confirmMembershipCheckout(userId, 'cs_test_coop1', stripe.provider, now)
    const pass = { status: 'active', currency: 'usd', monthlyCents: 799, currentPeriodEnd: '2027-01-20T12:00:00.000Z', ends: false, demo: false }
    expect((await membershipSummary(userId, 'usd', now)).pass).toEqual(pass as never)

    await cancelMembershipPass(userId, stripe.provider, now)
    expect((await membershipSummary(userId, 'usd', now)).pass).toEqual({ ...pass, ends: true } as never)
    // Nobody else sees it.
    expect((await membershipSummary(seedUser(), 'usd', now)).pass).toBeNull()
  })

  test('tells a payment that failed from a renewal still to come', async () => {
    const userId = seedUser()
    const stripe = fakeStripe()
    await activateMembershipPass(userId, { currency: 'usd' }, stripe.provider, now)
    const paid = stripe.pay('cs_test_coop1')
    await confirmMembershipCheckout(userId, 'cs_test_coop1', stripe.provider, now)
    expect((await membershipSummary(userId, 'usd', Date.parse('2027-01-21T12:00:00Z'))).pass).toMatchObject({ status: 'renewing' })
    await syncMembershipSubscription({ ...paid, status: 'past_due' } as Stripe.Subscription, now, stripe.provider)
    expect((await membershipSummary(userId, 'usd', now)).pass).toMatchObject({ status: 'suspended' })
    await cancelMembershipPass(userId, stripe.provider, now)
    expect((await membershipSummary(userId, 'usd', now)).pass).toBeNull()
  })

  test('a demo pass ends by itself', async () => {
    process.env.TIPAMI_ALLOW_DEMO_PASS = 'true'
    const userId = seedUser()
    await activateMembershipPass(userId, { currency: 'eur' }, undefined, now)
    expect(await membershipSummary(userId, 'eur', now)).toMatchObject({ offer: { billing: 'demo' }, pass: { status: 'active', demo: true, ends: true } })
    expect((await membershipSummary(userId, 'eur', now + 40 * 86_400_000)).pass).toBeNull()
  })
})
