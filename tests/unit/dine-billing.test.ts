import { describe, expect, spyOn, test } from 'bun:test'
import { log } from '@stacksjs/logging'
import { marketplaceOverview } from '../../app/Actions/Admin/marketplace-overview'
import { freezeDineBill, tableBill } from '../../app/Actions/Dine/bill'
import { beginDinePayment, dinePaymentStatus, recordDinePayment } from '../../app/Actions/Dine/billing'
import type { DinePaymentProvider } from '../../app/Actions/Dine/billing'
import type { DineRefundProvider } from '../../app/Actions/Dine/refunds'
import { allocateDineRefund } from '../../app/Actions/Dine/refund-allocation'
import { marketplaceDineRefunds, recheckDineRefund, reconcileDineShareRefund, recordDineRefundEvent, requestDineRefund, restaurantDinePayments, settleDineRefundOutside } from '../../app/Actions/Dine/refunds'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { settleShareOutside } from '../../app/Actions/Dine/settle-outside'
import { fullyRefunded } from '../../app/Actions/Loyalty/stamps'
import { sessionForToken } from '../../app/Actions/Dine/tables'
import { outstandingBalances, recordPayout, statementFor } from '../../app/Actions/Money/statements'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()
const buyer = { visitorToken: 'dinetestfixturebuyer001', userId: null }
const otherBuyer = { visitorToken: 'dinetestfixturebuyer002', userId: null }

async function seedTable(roundStatus = 'DELIVERED') {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({
    name: 'Pier Kitchen', slug: 'bills-test-kitchen', market_id: marketId, is_partner: 1, offers_dine_in: 1,
  })])
  const code = crypto.randomUUID().replaceAll('-', '')
  const otherCode = crypto.randomUUID().replaceAll('-', '')
  database.seed('tables', [
    { business_id: businessId, label: '1', seats: 2, qr_token: code, is_active: 1 },
    { business_id: businessId, label: '2', seats: 2, qr_token: otherCode, is_active: 1 },
  ])
  const opened = await sessionForToken(code)
  if (!opened.ok || !opened.joinSecret)
    throw new Error('The table did not open a tab.')
  const { session, joinSecret: secret } = opened
  const tabId = session.tab.id
  const [orderId] = database.seed('orders', [{
    business_id: businessId, table_id: session.table.id, tab_id: tabId, order_type: 'DINE_IN',
    status: roundStatus, currency: 'usd', total_amount: 2001, subtotal_cents: 2001,
  }])
  return { code, otherCode, tabId, orderId, businessId, secret }
}

/** A scan of the table code, as the session it opens or reaches, or null. */
async function scan(code: string, secret?: string, billReference?: string) {
  const result = await sessionForToken(code, { secret, billReference })
  return result.ok ? result.session : null
}

type Checkout = Parameters<typeof recordDinePayment>[0]

function stripeFixture() {
  let created = 0
  let session: Checkout
  const provider: DinePaymentProvider = {
    async create(share) {
      created++
      return session = {
        id: `cs_test_tab${share.share_number}`,
        client_reference_id: share.uuid,
        metadata: { tipamiDineAttempt: share.checkout_attempt! },
        livemode: false,
        mode: 'payment',
        status: 'open',
        payment_status: 'unpaid',
        amount_total: share.amount_cents,
        currency: share.currency,
        payment_intent: null,
        url: 'https://checkout.stripe.com/test',
      }
    },
    async retrieve() { return session },
    async expire() { return session = { ...session, status: 'expired', url: null } },
  }
  return {
    load: async () => provider,
    created: () => created,
    paid(): Checkout {
      const paymentIntent = {
        id: `pi_${session.id}`, amount: session.amount_total, amount_received: session.amount_total,
        currency: session.currency, status: 'succeeded', livemode: false,
      } as Checkout['payment_intent']

      return session = { ...session, status: 'complete', payment_status: 'paid', payment_intent: paymentIntent }
    },
  }
}

function originalLedger(orderId: number, businessId: number, cents = 2001) {
  database.seed('ledger_entries', [
    { party_type: 'business', party_id: businessId, kind: 'order_revenue', amount_cents: cents - 100 },
    { party_type: 'business', party_id: businessId, kind: 'tax_withheld', amount_cents: -200 },
    { party_type: 'platform', party_id: 0, kind: 'service_fee', amount_cents: 50 },
    { party_type: 'tax', party_id: 0, kind: 'tax_collected', amount_cents: 200 },
    { party_type: 'courier', party_id: 0, kind: 'tip', amount_cents: 50 },
  ].map(row => ({
    ...row, uuid: crypto.randomUUID(), order_id: orderId, currency: 'usd', description: row.kind, external_reference: '',
  })))
}

async function payTwoShares(code: string, tabId: number, secret: string) {
  const checkouts: Checkout[] = []
  for (const [index, diner] of [buyer, otherBuyer].entries()) {
    const stripe = stripeFixture()
    await beginDinePayment(code, tabId, secret, index + 1, diner, 'en', stripe.load)
    const checkout = stripe.paid()
    await recordDinePayment(checkout)
    checkouts.push(checkout)
  }
  return checkouts
}

type ProviderRefund = Awaited<ReturnType<DineRefundProvider['create']>>

function refundFixture(checkout: Checkout) {
  let created = 0
  let saved: ProviderRefund | undefined
  const provider: DineRefundProvider = {
    async checkout() { return checkout },
    async refunds() { return saved ? [saved] : [] },
    async create(paymentId, amount, reference) {
      created++
      return saved = {
        id: 're_share', amount, currency: 'usd', payment_intent: paymentId, status: 'pending',
        metadata: { tipamiDineRefund: reference },
      }
    },
  }
  return {
    provider,
    load: async () => provider,
    created: () => created,
    result: () => saved!,
    finish() { saved!.status = 'succeeded' },
  }
}

describe('dine-in bill settlement', () => {
  test('only the right table can freeze the bill after service', async () => {
    const { code, otherCode, tabId, orderId, secret } = await seedTable('SHIPPED')
    expect(await freezeDineBill(otherCode, tabId, secret)).toEqual({ ok: false, reason: 'table_not_found' })
    expect(await freezeDineBill(code, tabId, secret)).toEqual({ ok: false, reason: 'rounds_unserved' })
    assertDatabaseCount('dine_tab_shares', 0)
    expect((await advanceOrder(orderId, 'DELIVERED')).ok).toBe(true)

    const attempts = await Promise.all([freezeDineBill(code, tabId, secret), freezeDineBill(code, tabId, secret)])
    expect(attempts[0]).toEqual(attempts[1])
    expect(attempts[0]).toMatchObject({ ok: true, bill: { totalCents: 2001, paidCents: 0 } })
    expect(await tableBill(otherCode, tabId, secret)).toBeNull()
    expect((await scan(code, secret))?.tab).toMatchObject({ id: tabId, status: 'awaiting_payment' })
    assertDatabaseCount('dine_tab_shares', 1)
  })

  test('a second buyer cannot claim the same active Stripe checkout', async () => {
    const { code, tabId, secret } = await seedTable()
    await freezeDineBill(code, tabId, secret)
    const stripe = stripeFixture()

    const first = await beginDinePayment(code, tabId, secret, 1, buyer, 'en', stripe.load)
    expect(first).toEqual({ status: 201, checkoutUrl: 'https://checkout.stripe.com/test' })
    expect(await beginDinePayment(code, tabId, secret, 1, buyer, 'en', stripe.load)).toEqual(first)
    expect(await beginDinePayment(code, tabId, secret, 1, otherBuyer, 'en', stripe.load)).toEqual({
      status: 409, reason: 'share_claimed',
    })
    expect(stripe.created()).toBe(1)
  })

  test('only exact sandbox payment proof closes the tab and replay cannot charge twice', async () => {
    const { code, tabId, secret } = await seedTable()
    await freezeDineBill(code, tabId, secret)
    const stripe = stripeFixture()
    await beginDinePayment(code, tabId, secret, 1, buyer, 'en', stripe.load)
    const paid = stripe.paid()
    expect(await recordDinePayment({ ...paid, livemode: true })).toBeNull()
    expect(await recordDinePayment({ ...paid, amount_total: 2000 })).toBeNull()
    expect(await recordDinePayment({ ...paid, metadata: { tipamiDineAttempt: 'another-attempt' } })).toBeNull()
    assertDatabaseHas('tabs', { id: tabId, paid_cents: 0, status: 'awaiting_payment' })

    const confirmations = await Promise.all([recordDinePayment(paid), recordDinePayment(paid)])
    expect(confirmations[0]).toEqual(confirmations[1])
    expect(confirmations[0]).toMatchObject({ totalCents: 2001, paidCents: 2001, shares: [{ paid: true }] })
    assertDatabaseHas('tabs', { id: tabId, paid_cents: 2001, status: 'closed' })
    expect((await scan(code))?.tab.id).not.toBe(tabId)
  })

  test('a paid share leaves the remainder owing until the last diner pays', async () => {
    const { code, otherCode, tabId, orderId, businessId, secret } = await seedTable()
    database.seed('ledger_entries', [{
      uuid: crypto.randomUUID(), order_id: orderId, party_type: 'courier', party_id: 0,
      kind: 'tip', amount_cents: 200, currency: 'usd', description: 'Tip', external_reference: '',
    }])
    const bill = await freezeDineBill(code, tabId, secret, { mode: 'even', diners: 2 })
    expect(bill).toMatchObject({ ok: true, bill: { shares: [{amountCents:1001}, {amountCents:1000}] } })
    const first = stripeFixture()
    const second = stripeFixture()
    await beginDinePayment(code, tabId, secret, 1, buyer, 'en', first.load)
    await beginDinePayment(code, tabId, secret, 2, otherBuyer, 'en', second.load)
    await recordDinePayment(first.paid())
    assertDatabaseHas('tabs', { id: tabId, paid_cents: 1001, status: 'awaiting_payment' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'tip', party_type: 'courier', party_id: 0 })
    expect(await dinePaymentStatus('cs_test_tab1', otherBuyer)).toBeNull()
    const receipt = await dinePaymentStatus('cs_test_tab1', buyer)
    expect(receipt).toMatchObject({ status: 'paid', reviewPath: null })
    const reference = receipt!.bill.reference
    expect(receipt!.tablePath).toBe(`/t/${code}?bill=${reference}`)
    expect(await scan(otherCode, undefined, reference)).toBeNull()
    expect((await scan(code, undefined, reference))?.tab.id).toBe(tabId)

    await recordDinePayment(second.paid())
    await recordDinePayment(second.paid())
    assertDatabaseHas('tabs', { id: tabId, paid_cents: 2001, status: 'closed' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'tip', party_type: 'business', party_id: businessId, amount_cents: 200, description_key: 'dine_staff_tip' })
    assertDatabaseCount('ledger_entries', 1)
    expect(await dinePaymentStatus('cs_test_tab1', buyer)).toMatchObject({ status: 'paid', reviewPath: '/places/bills-test-kitchen#reviews', tablePath: null })

    // A stale return link must never open a tab or join the next party.
    expect((await scan(code, undefined, reference))?.tab).toMatchObject({ id: tabId, status: 'closed' })
    assertDatabaseCount('tabs', 1)
    const next = await scan(code)
    expect(next?.tab.id).not.toBe(tabId)
    expect((await scan(code, undefined, reference))?.tab.id).toBe(tabId)
    expect(await scan(code, undefined, '')).toBeNull()
    expect(await scan(code, undefined, crypto.randomUUID())).toBeNull()
    assertDatabaseCount('tabs', 2)
  })

  test('allocates a served round including tax, fees and tip to the assigned dishes', async () => {
    const { code, tabId, orderId, businessId, secret } = await seedTable()
    const [productId] = database.seed('products', [factory.product({ business_id: businessId })])
    const [main, sides] = database.seed('order_items', [
      { order_id: orderId, product_id: productId, quantity: 1, price: 1000 },
      { order_id: orderId, product_id: productId, quantity: 2, price: 250 },
    ])

    expect(await freezeDineBill(code, tabId, secret, {
      mode: 'by_item', diners: 2, assignments: [{ itemId: main, diner: 1 }, { itemId: main, diner: 2 }],
    })).toEqual({ ok: false, reason: 'invalid_split' })
    expect(await freezeDineBill(code, tabId, secret, {
      mode: 'by_item', diners: 2, assignments: [{ itemId: main, diner: 1 }, { itemId: sides, diner: 2 }],
    })).toMatchObject({ ok: true, bill: { totalCents: 2001, shares: [
      { amountCents: 1334, itemIds: [main] }, { amountCents: 667, itemIds: [sides] },
    ] } })
  })

})

describe('who can reach a table tab', () => {
  test('the printed code opens a tab; reaching it after that takes the secret the opener shares', async () => {
    const { code, otherCode, tabId, secret } = await seedTable('SHIPPED')

    // A photo of the code, scanned from anywhere while the party sits there.
    expect(await sessionForToken(code)).toEqual({ ok: false, reason: 'tab_private' })
    expect(await sessionForToken(code, { secret: 'not-the-secret-of-this-tab-000' })).toEqual({ ok: false, reason: 'tab_private' })
    expect(await freezeDineBill(code, tabId, '')).toEqual({ ok: false, reason: 'table_not_found' })
    expect(await freezeDineBill(code, tabId, 'not-the-secret-of-this-tab-000')).toEqual({ ok: false, reason: 'table_not_found' })

    // The party, with the invite.
    const joined = await sessionForToken(code, { secret })
    expect(joined).toMatchObject({ ok: true, joinSecret: secret, session: { tab: { id: tabId } } })
    // The secret is this table's tab and no other.
    expect((await sessionForToken(otherCode, { secret })).ok).toBe(true)
    assertDatabaseCount('tabs', 2)
  })

  test('a new tab gets a new secret, so the previous party reaches nothing at the next one', async () => {
    const { code, tabId, secret } = await seedTable()
    await freezeDineBill(code, tabId, secret)
    database.connection().query("UPDATE tabs SET status = 'closed' WHERE id = ?").run(tabId)

    const next = await sessionForToken(code)
    if (!next.ok)
      throw new Error('The next party could not open a tab.')
    expect(next.session.tab.id).not.toBe(tabId)
    expect(next.joinSecret).not.toBe(secret)
    expect(await sessionForToken(code, { secret })).toEqual({ ok: false, reason: 'tab_private' })
    expect(await freezeDineBill(code, next.session.tab.id, secret)).toEqual({ ok: false, reason: 'table_not_found' })
  })

  test('a tab opened and never ordered on stops holding the table after a while', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [businessId] = database.seed('businesses', [factory.business({ slug: 'idle-tab-kitchen', market_id: marketId, is_partner: 1, offers_dine_in: 1 })])
    const code = crypto.randomUUID().replaceAll('-', '')
    database.seed('tables', [{ business_id: businessId, label: '9', seats: 2, qr_token: code, is_active: 1 }])

    const first = await sessionForToken(code)
    if (!first.ok)
      throw new Error('The table did not open a tab.')
    expect(await sessionForToken(code)).toEqual({ ok: false, reason: 'tab_private' })

    const longAgo = new Date(Date.now() - 31 * 60 * 1000).toISOString()
    database.connection().query('UPDATE tabs SET opened_at = ? WHERE id = ?').run(longAgo, first.session.tab.id)
    const second = await sessionForToken(code)
    expect(second.ok).toBe(true)
    assertDatabaseHas('tabs', { id: first.session.tab.id, status: 'abandoned' })
  })
})

describe('the tab as the table sees it', () => {
  test('shows each round as ordered, after the menu is renamed, repriced or archived', async () => {
    const { code, orderId, businessId, secret } = await seedTable('SHIPPED')
    const [soup, bread] = database.seed('products', [
      factory.product({ business_id: businessId, name: 'Tomato Soup', price: 650 }),
      factory.product({ business_id: businessId, name: 'Sourdough', price: 300 }),
    ])
    const [bowl, loaf] = database.seed('order_items', [
      { order_id: orderId, product_id: soup, quantity: 1, price: 650, product_name: 'Tomato Soup' },
      { order_id: orderId, product_id: bread, quantity: 2, price: 300, product_name: 'Sourdough' },
    ])
    const [groupId] = database.seed('modifier_groups', [{ name: 'Extras', min_selections: 0, max_selections: 3, allows_quantity: 1, product_id: soup, position: 1 }])
    const [large, croutons] = database.seed('modifiers', [
      { name: 'Large', price_delta_cents: 0, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 1 },
      { name: 'Croutons', price_delta_cents: 0, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 2 },
    ])
    database.seed('order_item_modifiers', [
      { uuid: crypto.randomUUID(), order_item_id: bowl, modifier_id: large, group_name: 'Extras', name: 'Large', price_delta_cents: 0, quantity: 1 },
      { uuid: crypto.randomUUID(), order_item_id: bowl, modifier_id: croutons, group_name: 'Extras', name: 'Croutons', price_delta_cents: 0, quantity: 2 },
    ])
    const [secondRound] = database.seed('orders', [{
      business_id: businessId, tab_id: (await scan(code, secret))!.tab.id, order_type: 'DINE_IN', status: 'PENDING', currency: 'usd', total_amount: 300, subtotal_cents: 300,
    }])
    const [refill] = database.seed('order_items', [{ order_id: secondRound, product_id: bread, quantity: 1, price: 300, product_name: 'Sourdough' }])

    const connection = database.connection()
    connection.query("UPDATE products SET name = 'Roast Tomato Soup', price = 900 WHERE id = ?").run(soup)
    connection.query("UPDATE products SET archived_at = '2026-12-01 10:00:00', is_available = 0 WHERE id = ?").run(bread)

    const session = (await scan(code, secret))!
    expect(session.rounds).toEqual([
      expect.objectContaining({ orderId, items: [
        { id: bowl, name: 'Tomato Soup', quantity: 1, priceCents: 650, modifiers: ['Large', '2× Croutons'] },
        { id: loaf, name: 'Sourdough', quantity: 2, priceCents: 300, modifiers: [] },
      ] }),
      expect.objectContaining({ orderId: secondRound, items: [
        { id: refill, name: 'Sourdough', quantity: 1, priceCents: 300, modifiers: [] },
      ] }),
    ])
  })
})

describe('dine-in share refunds', () => {
  test('reconciles one delayed refund once while the other receipt and settled bill stay paid', async () => {
    const { code, tabId, orderId, businessId, secret } = await seedTable()
    originalLedger(orderId, businessId)
    await freezeDineBill(code, tabId, secret, { mode: 'even', diners: 2 })
    const [payment] = await payTwoShares(code, tabId, secret)
    const stripe = refundFixture(payment!)
    const [userId] = database.seed('users', [{ name: 'Restaurant manager', email: 'manager@example.invalid', password: 'x' }])
    const [second, first] = await restaurantDinePayments('bills-test-kitchen', tabId)
    expect(first).toMatchObject({ amountCents: 1001, refundState: null, shareNumber: 1 })
    expect(second).toMatchObject({ amountCents: 1000, refundState: null, shareNumber: 2 })

    const id = Number(first!.id)
    expect(await requestDineRefund('another-restaurant', id, userId!)).toBeNull()
    const requests = await Promise.all([
      requestDineRefund('bills-test-kitchen', id, userId!),
      requestDineRefund('bills-test-kitchen', id, userId!),
    ])
    expect(requests).toEqual(['pending', 'pending'])
    assertDatabaseCount('dine_share_refunds', 1)
    assertDatabaseCount('jobs', 1)
    assertDatabaseHas('jobs', { queue: 'dine-refunds' })
    const { id: refundId } = database.connection().query<{ id: number }, []>('SELECT id FROM dine_share_refunds').get()!
    expect(await marketplaceDineRefunds()).toEqual([{
      id: refundId, state: 'pending', reason: null, reasonDetail: null, amountCents: 1001, currency: 'usd',
      tabId, shareNumber: 1, businessName: 'Pier Kitchen', tableName: '1',
    }])
    expect((await marketplaceOverview()).dineIn).toBe(1)
    expect(await dinePaymentStatus(payment!.id, buyer)).toMatchObject({ refund: { status: 'pending' } })

    await reconcileDineShareRefund(refundId, 0, 0, false, stripe.load)
    assertDatabaseHas('dine_share_refunds', { id: refundId, state: 'pending', stripe_refund_id: 're_share', check_number: 1 })
    assertDatabaseCount('ledger_entries', 5)
    stripe.finish()

    await Promise.all([
      reconcileDineShareRefund(refundId, 1, 1, false, stripe.load),
      reconcileDineShareRefund(refundId, 1, 1, false, stripe.load),
    ])
    expect(stripe.created()).toBe(1)
    expect(await requestDineRefund('bills-test-kitchen', id, userId!)).toBe('refunded')
    expect(await recheckDineRefund(refundId)).toBe(false)
    expect(await marketplaceDineRefunds()).toEqual([])
    expect((await marketplaceOverview()).dineIn).toBe(0)
    expect(await dinePaymentStatus(payment!.id, buyer)).toMatchObject({
      status: 'paid', refund: { status: 'refunded' }, bill: { totalCents: 2001, paidCents: 2001 },
    })
    expect(await dinePaymentStatus(payment!.id, otherBuyer)).toBeNull()
    expect(await dinePaymentStatus('cs_test_tab2', otherBuyer)).toMatchObject({ status: 'paid', refund: null })
    assertDatabaseHas('tabs', { id: tabId, status: 'closed', paid_cents: 2001 })
    assertDatabaseHas('orders', { id: orderId, status: 'DELIVERED' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'refund', amount_cents: -876, description_key: 'dine_share_refund' })
    expect(database.connection().query(
      "SELECT party_type, amount_cents FROM ledger_entries WHERE kind = 'refund' ORDER BY party_type",
    ).all()).toEqual([
      { party_type: 'business', amount_cents: -876 },
      { party_type: 'platform', amount_cents: -25 },
      { party_type: 'tax', amount_cents: -100 },
    ])

    const succeeded = { ...stripe.result() }
    await recordDineRefundEvent({ ...succeeded, status: 'failed', payment_intent: 'pi_another_share' })
    expect(await dinePaymentStatus(payment!.id, buyer)).toMatchObject({ refund: { status: 'refunded' } })
    const failed = { ...succeeded, status: 'failed', failure_reason: 'expired_or_canceled_card' as const }
    await Promise.all([recordDineRefundEvent(failed), recordDineRefundEvent(failed)])
    await recordDineRefundEvent(succeeded)
    expect(await marketplaceDineRefunds()).toMatchObject([{ state: 'review', reason: 'failed', reasonDetail: 'refund_failed: expired_or_canceled_card' }])
    expect(await dinePaymentStatus(payment!.id, buyer)).toMatchObject({ refund: { status: 'failed' } })
    expect(await dinePaymentStatus('cs_test_tab2', otherBuyer)).toMatchObject({ status: 'paid', refund: null })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'refund', amount_cents: 876, description_key: 'dine_refund_failed' })
    expect(database.connection().query(
      "SELECT COUNT(*) AS entries, SUM(amount_cents) AS cents FROM ledger_entries WHERE kind = 'refund'",
    ).get()).toEqual({ entries: 6, cents: 0 })
  })

  /** A share whose refund Stripe accepted and then could not deliver. */
  async function failedRefund() {
    const { code, tabId, orderId, businessId, secret } = await seedTable()
    originalLedger(orderId, businessId)
    await freezeDineBill(code, tabId, secret, { mode: 'even', diners: 2 })
    const [payment] = await payTwoShares(code, tabId, secret)
    const [userId] = database.seed('users', [{ name: 'Operator', email: 'operator@example.invalid', password: 'x' }])
    const [, first] = await restaurantDinePayments('bills-test-kitchen', tabId)
    await requestDineRefund('bills-test-kitchen', Number(first!.id), userId!)
    const { id } = database.connection().query<{ id: number }, []>('SELECT id FROM dine_share_refunds').get()!
    const held: ProviderRefund[] = []
    const provider: DineRefundProvider = {
      checkout: async () => payment!,
      refunds: async () => held,
      create: async (paymentId, amount, reference, attempt) => {
        const refund = { id: `re_attempt${attempt}`, amount, currency: 'usd', payment_intent: paymentId, status: 'succeeded',
          metadata: { tipamiDineRefund: reference, ...(attempt ? { tipamiDineRefundAttempt: String(attempt) } : {}) } }
        held.push(refund)
        return refund
      },
    }
    await reconcileDineShareRefund(id, 0, 0, false, async () => provider)
    held[0]!.status = 'failed'
    await recordDineRefundEvent(held[0]!)
    expect(await marketplaceDineRefunds()).toMatchObject([{ state: 'review', reason: 'failed' }])
    const check = () => database.connection().query<{ check_number: number }, []>('SELECT check_number FROM dine_share_refunds').get()!.check_number
    return { id, userId: userId!, businessId: businessId!, held, check, load: async () => provider }
  }
  const refunded = () => database.connection().query(
    'SELECT party_type, SUM(amount_cents) AS cents FROM ledger_entries WHERE kind = \'refund\' GROUP BY party_type HAVING cents <> 0 ORDER BY party_type',
  ).all()
  const wholeShare = [{ party_type: 'business', cents: -876 }, { party_type: 'platform', cents: -25 }, { party_type: 'tax', cents: -100 }]

  test('a refund Stripe could not deliver is asked for again as a new attempt', async () => {
    const { id, held, check, load } = await failedRefund()
    expect(refunded()).toEqual([])
    expect(await recheckDineRefund(id)).toBe(true)
    await reconcileDineShareRefund(id, check(), 0, false, load)
    expect(held.map(refund => refund.id)).toEqual(['re_attempt0', 're_attempt1'])
    expect(refunded()).toEqual(wholeShare)
    // The first attempt's failure, delivered late, says nothing about the second.
    await recordDineRefundEvent(held[0]!)
    assertDatabaseHas('dine_share_refunds', { id, state: 'refunded', stripe_refund_id: 're_attempt1', attempt: 1 })
    expect(refunded()).toEqual(wholeShare)
  })

  test('a guest given credit for the meal since is not refunded as well', async () => {
    const { id, userId, businessId } = await failedRefund()
    const share = database.connection().query<{ customer_id: number, tab_id: number, share: number }, [number]>(
      'SELECT share.customer_id, share.tab_id, share.id AS share FROM dine_tab_shares AS share JOIN dine_share_refunds AS refund ON refund.dine_tab_share_id = share.id WHERE refund.id = ?',
    ).get(id)!
    const order = database.connection().query<{ id: number }, [number]>('SELECT id FROM orders WHERE tab_id = ?').get(share.tab_id)!
    database.connection().run('UPDATE orders SET status = \'DELIVERED\' WHERE id = ?', [order.id])
    database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: share.customer_id, business_id: businessId, amount_cents: 1001, currency: 'usd', reason: 'Order issue credit', order_id: order.id }])

    expect(await settleDineRefundOutside(id, 'platform', userId)).toBe('credited')
    expect(await recheckDineRefund(id)).toBe('credited')
    expect(refunded()).toEqual([])
    assertDatabaseHas('dine_share_refunds', { id, state: 'review', review_reason: 'credited', attempt: 0 })
    // It is closed for the operator, and the restaurant sees why.
    expect(await marketplaceDineRefunds()).toEqual([])
    expect((await restaurantDinePayments('bills-test-kitchen', share.tab_id)).find(row => row.id === share.share)).toMatchObject({ refundState: 'credited' })
    expect(await requestDineRefund('bills-test-kitchen', share.share, userId)).toBe('credited')
  })

  test.each(['restaurant', 'platform'] as const)('a guest the %s paid back another way is settled once', async (by) => {
    const { id, userId, businessId } = await failedRefund()
    const before = Number((await statementFor('business', businessId))?.balanceCents)
    expect(await settleDineRefundOutside(id, by, userId)).toBe(true)
    expect(await settleDineRefundOutside(id, by, userId)).toBe(false)
    expect(refunded()).toEqual(wholeShare)
    // Stripe left the guest's 10.01 with Tipami. A restaurant that paid from its till is owed it.
    expect(Number((await statementFor('business', businessId))?.balanceCents)).toBe(before - 876 + (by === 'restaurant' ? 1001 : 0))
    assertDatabaseHas('dine_share_refunds', { id, state: 'refunded', settled_outside_by: by, user_id: userId })
    expect(await marketplaceDineRefunds()).toEqual([])
  })

  test('a refund Stripe never received is sent again only once its first request is long forgotten', async () => {
    const { code, tabId, orderId, businessId, secret } = await seedTable()
    originalLedger(orderId, businessId)
    await freezeDineBill(code, tabId, secret, { mode: 'even', diners: 2 })
    const [payment] = await payTwoShares(code, tabId, secret)
    const [userId] = database.seed('users', [{ name: 'Operator', email: 'operator@example.invalid', password: 'x' }])
    const [, first] = await restaurantDinePayments('bills-test-kitchen', tabId)
    await requestDineRefund('bills-test-kitchen', Number(first!.id), userId!)
    const stripe = refundFixture(payment!)
    const { id, requested_at: requested } = database.connection().query<{ id: number, requested_at: number }, []>('SELECT id, requested_at FROM dine_share_refunds').get()!
    await reconcileDineShareRefund(id, 0, 0, true, stripe.load)
    expect(await marketplaceDineRefunds()).toMatchObject([{ reason: 'confirmation' }])

    expect(await recheckDineRefund(id, requested + 3600)).toBe(true)
    assertDatabaseHas('dine_share_refunds', { id, attempt: 0 })
    await reconcileDineShareRefund(id, 2, 0, true, stripe.load)
    expect(stripe.created()).toBe(0)

    expect(await recheckDineRefund(id, requested + 26 * 3600)).toBe(true)
    assertDatabaseHas('dine_share_refunds', { id, attempt: 1 })
    await reconcileDineShareRefund(id, 4, 0, false, stripe.load)
    expect(stripe.created()).toBe(1)
  })

  test('uses the original item assignments across rounds for both diner allocations', async () => {
    const { code, tabId, orderId, businessId, secret } = await seedTable()
    const [otherRound] = database.seed('orders', [{
      business_id: businessId, tab_id: tabId, order_type: 'DINE_IN', status: 'DELIVERED', currency: 'usd',
      total_amount: 555, subtotal_cents: 555,
    }])
    const [productId] = database.seed('products', [factory.product({ business_id: businessId })])
    const [main, sides] = database.seed('order_items', [
      { order_id: orderId, product_id: productId, quantity: 1, price: 1500 },
      { order_id: otherRound, product_id: productId, quantity: 1, price: 400 },
    ])
    originalLedger(orderId, businessId)
    originalLedger(otherRound!, businessId, 555)
    await freezeDineBill(code, tabId, secret, {
      mode: 'by_item', diners: 2, assignments: [{ itemId: main!, diner: 1 }, { itemId: sides!, diner: 2 }],
    })
    await payTwoShares(code, tabId, secret)
    const [first, second] = await Promise.all([
      allocateDineRefund(tabId, businessId!, 1), allocateDineRefund(tabId, businessId!, 2),
    ])
    expect(first?.map(row => row.orderId)).toEqual([orderId, orderId, orderId])
    expect(second?.map(row => row.orderId)).toEqual([otherRound, otherRound, otherRound])
    expect(first?.reduce((sum, row) => sum + row.cents, 0)).toBe(2001)
    expect(second?.reduce((sum, row) => sum + row.cents, 0)).toBe(555)
  })

  test('a mismatched Stripe payment goes to review without creating a refund', async () => {
    const { code, tabId, orderId, businessId, secret } = await seedTable()
    originalLedger(orderId, businessId)
    await freezeDineBill(code, tabId, secret, { mode: 'even', diners: 2 })
    const [payment, unrelatedPayment] = await payTwoShares(code, tabId, secret)
    const [userId] = database.seed('users', [{ name: 'Restaurant manager', email: 'manager@example.invalid', password: 'x' }])
    const [, first] = await restaurantDinePayments('bills-test-kitchen')
    await requestDineRefund('bills-test-kitchen', Number(first!.id), userId!)
    const [refund] = await marketplaceDineRefunds()
    const stripe = refundFixture(unrelatedPayment!)
    const refundId = Number(refund!.id)
    await reconcileDineShareRefund(refundId, 0, 0, false, stripe.load)
    expect(await marketplaceDineRefunds()).toMatchObject([{ state: 'review', reason: 'payment', reasonDetail: null }])
    expect(stripe.created()).toBe(0)
    assertDatabaseCount('ledger_entries', 5)

    expect(await recheckDineRefund(refundId)).toBe(true)
    expect(await recheckDineRefund(refundId)).toBe(true)
    assertDatabaseCount('jobs', 2)
    const checked = refundFixture(payment!)
    await reconcileDineShareRefund(refundId, 2, 0, true, checked.load)
    expect(await marketplaceDineRefunds()).toMatchObject([{ state: 'review', reason: 'confirmation' }])
    expect(checked.created()).toBe(0)
  })

  test('a refund Stripe refuses outright shows the operator what Stripe said, until a recheck clears it', async () => {
    const { code, tabId, orderId, businessId, secret } = await seedTable()
    originalLedger(orderId, businessId)
    await freezeDineBill(code, tabId, secret, { mode: 'even', diners: 2 })
    const [payment] = await payTwoShares(code, tabId, secret)
    const [userId] = database.seed('users', [{ name: 'Restaurant manager', email: 'manager@example.invalid', password: 'x' }])
    const [, share] = await restaurantDinePayments('bills-test-kitchen')
    await requestDineRefund('bills-test-kitchen', Number(share!.id), userId!)
    const [refund] = await marketplaceDineRefunds()
    const stripe = refundFixture(payment!)
    stripe.provider.create = async () => {
      throw Object.assign(new Error('Charge ch_123 has been fully disputed.'), { type: 'StripeInvalidRequestError', statusCode: 400, code: 'charge_disputed' })
    }
    const error = spyOn(log, 'error').mockImplementation(async () => {})
    try {
      await reconcileDineShareRefund(Number(refund!.id), 0, 0, false, stripe.load)
    }
    finally {
      error.mockRestore()
    }
    expect(await marketplaceDineRefunds()).toMatchObject([{
      state: 'review', reason: 'provider', reasonDetail: 'charge_disputed: Charge ch_123 has been fully disputed.',
    }])
    expect(await recheckDineRefund(Number(refund!.id))).toBe(true)
    assertDatabaseHas('dine_share_refunds', { id: Number(refund!.id), state: 'pending', review_reason: null, review_detail: null })
  })
})

describe('dine-in payout eligibility', () => {
  test('holds all order credits until the complete split is verified, including in Marketplace balances', async () => {
    const { code, tabId, orderId, businessId, secret } = await seedTable()
    originalLedger(orderId, businessId)
    const statement = () => statementFor('business', businessId!, 'usd')
    const payout = () => recordPayout('business', businessId!, 100, { currency: 'usd' })
    expect(await statement()).toMatchObject({
      outstandingCents: 0, pendingCents: 1701, lines: expect.arrayContaining([expect.objectContaining({ settlement: 'pending' })]),
    })
    expect(await payout()).toEqual({ ok: false, reason: 'limit' })

    await freezeDineBill(code, tabId, secret, { mode: 'even', diners: 2 })
    const first = stripeFixture()
    await beginDinePayment(code, tabId, secret, 1, buyer, 'en', first.load)
    await recordDinePayment(first.paid())
    expect(await statement()).toMatchObject({ outstandingCents: 0, pendingCents: 1701 })
    expect(await outstandingBalances()).toEqual(expect.arrayContaining([
      expect.objectContaining({ partyType: 'business', partyId: businessId, currency: 'usd', balanceCents: 0, pendingCents: 1701 }),
      expect.objectContaining({ partyType: 'platform', currency: 'usd', balanceCents: 0, pendingCents: 50 }),
      expect.objectContaining({ partyType: 'tax', currency: 'usd', balanceCents: 0, pendingCents: 200 }),
    ]))
    expect(await payout()).toEqual({ ok: false, reason: 'limit' })

    const second = stripeFixture()
    await beginDinePayment(code, tabId, secret, 2, otherBuyer, 'en', second.load)
    await recordDinePayment(second.paid())
    expect(await statement()).toMatchObject({ outstandingCents: 1751, pendingCents: 0 })
    expect(await payout()).toEqual({ ok: true, paidCents: 100, currency: 'usd' })
    expect(await statement()).toMatchObject({ outstandingCents: 1651, pendingCents: 0 })
  })

  test('a legacy closed tab must have a verified payment and cancelled unpaid rounds are unearned', async () => {
    const { tabId, orderId, businessId, secret } = await seedTable()
    originalLedger(orderId, businessId)
    database.connection().query("UPDATE tabs SET status = 'closed', total_cents = 2001 WHERE id = ?").run(tabId)
    const statement = () => statementFor('business', businessId!, 'usd')
    expect(await statement()).toMatchObject({ outstandingCents: 0, pendingCents: 1701 })

    const [paymentId] = database.seed('payments', [{
      order_id: orderId, amount: 2000, currency: 'usd', status: 'succeeded',
      payment_provider: 'stripe', transaction_id: 'pi_legacy_payment', method: 'creditCard',
    }])
    expect(await statement()).toMatchObject({ outstandingCents: 0, pendingCents: 1701 })
    database.connection().query('UPDATE payments SET amount = 2001 WHERE id = ?').run(paymentId!)
    expect(await statement()).toMatchObject({ outstandingCents: 1701, pendingCents: 0 })

    database.connection().query('DELETE FROM payments WHERE id = ?').run(paymentId!)
    database.connection().query("UPDATE orders SET status = 'CANCELLED' WHERE id = ?").run(orderId)
    const cancelled = await statement()
    expect(cancelled).toMatchObject({ outstandingCents: 0, pendingCents: 0 })
    expect(cancelled?.lines.map(line => line.settlement)).toEqual(['unearned', 'unearned'])
  })
})

describe('a table that is only partly paid', () => {
  async function halfPaidTable() {
    const table = await seedTable()
    originalLedger(table.orderId, table.businessId)
    await freezeDineBill(table.code, table.tabId, table.secret, { mode: 'even', diners: 2 })
    const paying = stripeFixture()
    await beginDinePayment(table.code, table.tabId, table.secret, 1, buyer, 'en', paying.load)
    await recordDinePayment(paying.paid())
    const [staff] = database.seed('users', [{ name: 'Restaurant manager', email: 'manager@example.invalid', password: 'x' }])
    return { ...table, staff: staff! }
  }
  const slug = 'bills-test-kitchen'

  test('staff close the share a guest paid at the restaurant, which then owes Tipami its part', async () => {
    const { code, secret, tabId, businessId, staff } = await halfPaidTable()
    expect(await statementFor('business', businessId)).toMatchObject({ balanceCents: 0 })

    // The guest had a card form open. It is ended first, so they cannot pay twice.
    const open = stripeFixture()
    await beginDinePayment(code, tabId, secret, 2, otherBuyer, 'en', open.load)
    expect(await settleShareOutside(slug, tabId, 2, 'paid_directly', staff, async () => null)).toBe('provider_unavailable')
    expect(await settleShareOutside('another-kitchen', tabId, 2, 'paid_directly', staff, open.load)).toBe('unavailable')
    expect(await settleShareOutside(slug, tabId, 2, 'paid_directly', staff, open.load)).toBe('closed')
    expect((await (await open.load()).retrieve('')).status).toBe('expired')
    expect(await settleShareOutside(slug, tabId, 2, 'written_off', staff, open.load)).toBe('unavailable')
    expect(await beginDinePayment(code, tabId, secret, 2, otherBuyer, 'en', open.load)).toMatchObject({ status: 409 })

    // 2001 was served: 1751 for the restaurant, 250 for Tipami and tax. It already holds 1000 in cash.
    assertDatabaseHas('tabs', { id: tabId, status: 'closed', paid_cents: 1001 })
    expect(await tableBill(code, tabId, secret)).toMatchObject({ paidCents: 1001, dueCents: 0, shares: [{ paid: true }, { paid: false, closedOutside: 'paid_directly' }] })
    expect(await statementFor('business', businessId)).toMatchObject({ balanceCents: 751, pendingCents: 0 })
    expect(await statementFor('platform', 0)).toMatchObject({ balanceCents: 50 })
  })

  test('a share written off costs everybody their part, and the paid one can still be refunded', async () => {
    const { tabId, businessId, staff } = await halfPaidTable()
    expect(await settleShareOutside(slug, tabId, 2, 'written_off', staff, async () => null)).toBe('closed')
    const balances = await outstandingBalances()
    // What is left to hand out is exactly what Stripe collected.
    expect(balances.reduce((sum, row) => sum + Number(row.balanceCents), 0)).toBe(1001)

    const [share] = await restaurantDinePayments(slug, tabId)
    expect(await requestDineRefund(slug, share!.id, staff)).toBe('pending')
    expect(await allocateDineRefund(tabId, businessId, 2)).toBeNull()
  })

  test('refunding the one share paid here does not make the whole table refunded', async () => {
    const { tabId, orderId, staff } = await halfPaidTable()
    await settleShareOutside(slug, tabId, 2, 'paid_directly', staff, async () => null)
    const [share] = await restaurantDinePayments(slug, tabId)
    await requestDineRefund(slug, share!.id, staff)
    database.connection().run('UPDATE dine_share_refunds SET state = \'refunded\', refunded_at = 1')
    // The other guest paid the restaurant, so the visit still earns its stamp.
    expect(await fullyRefunded(orderId)).toBe(false)
    database.connection().run('UPDATE dine_tab_shares SET closed_outside = \'written_off\' WHERE closed_outside IS NOT NULL')
    expect(await fullyRefunded(orderId)).toBe(true)
  })

  test('a diner given credit for the meal is not refunded their share as well', async () => {
    const { tabId, orderId, staff } = await halfPaidTable()
    await settleShareOutside(slug, tabId, 2, 'paid_directly', staff, async () => null)
    const [share] = await restaurantDinePayments(slug, tabId)
    const payer = database.connection().query<{ customer_id: number }, [number]>('SELECT customer_id FROM dine_tab_shares WHERE id = ?').get(share!.id)!
    database.seed('store_credits', [{
      uuid: crypto.randomUUID(), customer_id: payer.customer_id, amount_cents: 500, currency: 'usd', order_id: orderId, reason: `Order #${orderId} approved issue credit`,
    }])
    expect(await requestDineRefund(slug, share!.id, staff)).toBe('credited')
    assertDatabaseCount('dine_share_refunds', 0)
  })
})
