import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { stripe } from '@stacksjs/payments'
import { beginShareCheckout } from '../../app/Actions/Csa/billing'
import { membershipsFor } from '../../app/Actions/Csa/membership'
import { factory, refreshDatabase } from '../support/database'

/** Opening the Stripe page that sells a farm share, and what happens when the buyer goes back. */

const database = refreshDatabase()
const visitorToken = 'farmcheckoutbuyer12345'
const savedStripe = config.payment.stripe
const savedSecret = process.env.STRIPE_CSA_WEBHOOK_SECRET
const sessions = new Map<string, any>()
let period = 0
let failNext: Error | null = null
let spies: Array<{ mockRestore: () => void }> = []

beforeEach(() => {
  config.payment.stripe = { ...savedStripe, secretKey: 'sk_test_farmcheckout', publishableKey: 'pk_test_farmcheckout' }
  process.env.STRIPE_CSA_WEBHOOK_SECRET = 'whsec_farmcheckoutfixture'
  sessions.clear()
  failNext = null
  const checkout = stripe.checkout.sessions
  spies = [
    spyOn(checkout, 'create').mockImplementation((async (params: any) => {
      if (failNext) {
        const error = failNext
        failNext = null
        throw error
      }
      const id = `cs_test_farm${sessions.size + 1}`
      const session = { id, livemode: false, mode: 'subscription', status: 'open', url: `https://checkout.stripe.com/c/pay/${id}`, client_reference_id: params.client_reference_id }
      sessions.set(id, session)
      return session
    }) as never),
    spyOn(checkout, 'retrieve').mockImplementation((async (id: string) => sessions.get(id)) as never),
    spyOn(checkout, 'expire').mockImplementation((async (id: string) => {
      const closed = { ...sessions.get(id), status: 'expired', url: null }
      sessions.set(id, closed)
      return closed
    }) as never),
  ]
})

afterEach(() => {
  spies.forEach(spy => spy.mockRestore())
  config.payment.stripe = savedStripe
  if (savedSecret === undefined)
    delete process.env.STRIPE_CSA_WEBHOOK_SECRET
  else
    process.env.STRIPE_CSA_WEBHOOK_SECRET = savedSecret
})

function farm() {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({ slug: 'a-farm', name: 'A Farm', type: 'farm', is_partner: 1, market_id: marketId, offers_pickup: 1, offers_delivery: 1 })])
  return database.seed('csa_plans', [factory.csaPlan({ business_id: businessId })])[0]!
}

const enrollments = () => database.connection().query('SELECT status, note, stripe_checkout_id FROM csa_enrollments ORDER BY id').all()
const begin = (planId: number, note = '') => beginShareCheckout({ planId, fulfilment: 'pickup', name: 'Member', note, visitorToken, userId: null } as never, 'en')

test('the same choice goes back to the page already open', async () => {
  const planId = farm()
  const first = await begin(planId)
  expect(first).toEqual({ status: 201, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_farm1' })
  expect(await begin(planId)).toEqual(first)
  expect(sessions.size).toBe(1)
})

test('a changed choice closes the old page and sells the new one', async () => {
  const planId = farm()
  await begin(planId, 'no beets')
  expect(await begin(planId, 'extra beets')).toEqual({ status: 201, checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_farm2' })
  expect(sessions.get('cs_test_farm1')).toMatchObject({ status: 'expired' })
  expect(enrollments()).toEqual([
    { status: 'expired', note: 'no beets', stripe_checkout_id: 'cs_test_farm1' },
    { status: 'pending', note: 'extra beets', stripe_checkout_id: 'cs_test_farm2' },
  ])
})

test('a checkout already paid is kept, whatever the buyer changes afterwards', async () => {
  const planId = farm()
  await begin(planId, 'no beets')
  sessions.set('cs_test_farm1', { ...sessions.get('cs_test_farm1'), status: 'complete', url: null })
  const again = await begin(planId, 'extra beets')
  expect(again).toMatchObject({ status: 200 })
  expect(again.checkoutUrl).toContain('checkout=cs_test_farm1')
  expect(sessions.size).toBe(1)
})

test('a failed attempt does not stop the next one', async () => {
  const planId = farm()
  failNext = new Error('Stripe is having a moment')
  expect(await begin(planId)).toMatchObject({ status: 502 })
  expect(await begin(planId)).toMatchObject({ status: 201 })
  expect(enrollments()).toMatchObject([{ status: 'expired' }, { status: 'pending', stripe_checkout_id: 'cs_test_farm1' }])
})

test('an attempt another request is still opening is left to it', async () => {
  const planId = farm()
  failNext = Object.assign(new Error('Another request is using this key'), { type: 'StripeIdempotencyError' })
  expect(await begin(planId)).toMatchObject({ status: 502 })
  expect(enrollments()).toMatchObject([{ status: 'pending' }])
})

test('a member is told how many paid boxes are still to come', async () => {
  const planId = farm()
  await begin(planId)
  const { id: enrollmentId, customer_id: customerId } = database.connection().query('SELECT id, customer_id FROM csa_enrollments').get() as { id: number, customer_id: number }
  const [shareId] = database.seed('csa_subscriptions', [{ uuid: crypto.randomUUID(), csa_plan_id: planId, customer_id: customerId, status: 'active', fulfilment: 'pickup', next_box_at: '2027-01-06' }])
  database.connection().query('UPDATE csa_enrollments SET csa_subscription_id = ? WHERE id = ?').run(shareId!, enrollmentId)
  const waiting = async () => (await membershipsFor(visitorToken))[0]
  const paid = (count: number) => database.seed('csa_invoices', Array.from({ length: count }, () => ({
    csa_subscription_id: shareId, stripe_invoice_id: `in_${crypto.randomUUID().slice(0, 8)}`, amount_cents: 2500, currency: 'usd', paid_at: 1,
    period_start: ++period, period_end: period + 1,
  })))

  paid(1)
  // One paid box is simply the next one.
  expect(await waiting()).toMatchObject({ boxesWaiting: 0, paidBoxPending: false })
  paid(2)
  expect(await waiting()).toMatchObject({ boxesWaiting: 2, paidBoxPending: false })
  database.connection().query(`UPDATE csa_subscriptions SET status = 'cancelled' WHERE id = ?`).run(shareId!)
  expect(await waiting()).toMatchObject({ boxesWaiting: 2, paidBoxPending: true })
})
