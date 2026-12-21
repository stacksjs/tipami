import { describe, expect, test } from 'bun:test'
import { groupPaymentLinks, paidGroupSettlement, recordGroupPayments, sameGroupMerchant, savedGroupCheckout } from '../../app/Actions/Order/group-settlement'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

/*
 * A split-pay group order is placed only once every diner's card has paid
 * exactly their share, for this group, in this mode. The happy path runs end
 * to end with group checkout; this is every way the settlement must say no,
 * read against real rows and a fake Stripe that answers what it is told.
 */

const database = refreshDatabase()
const host = { visitorToken: 'settlementhosttoken123', userId: null }
const TOTAL = 2000

async function lockedGroup(fields: { status?: string, checkout?: Record<string, unknown> } = {}) {
  const [marketId] = database.seed('markets', [factory.market({ slug: `market-${crypto.randomUUID().slice(0, 8)}` })])
  const [businessId] = database.seed('businesses', [factory.business({ slug: 'split-kitchen', market_id: marketId, is_partner: 1 })])
  const hostCustomer = await customerForVisitor(host.visitorToken)
  const code = `G${crypto.randomUUID().slice(0, 6).toUpperCase()}`
  const [groupId] = database.seed('group_orders', [{
    code, uuid: crypto.randomUUID(), business_id: businessId, customer_id: hostCustomer, status: fields.status ?? 'locked', payment_mode: 'split',
  }])
  const checkout = { businessSlug: 'split-kitchen', fulfilment: 'pickup', currency: 'usd', pricing: { totalCents: TOTAL }, ...fields.checkout }
  database.seed('group_checkouts', [{ group_order_id: groupId, checkout: JSON.stringify(checkout), items: JSON.stringify([{ productId: 1, quantity: 2 }]) }])
  return { code, groupId: groupId!, hostCustomer: hostCustomer! }
}

function share(groupId: number, memberKey: string, amount: number, fields: Record<string, unknown> = {}) {
  const uuid = crypto.randomUUID()
  database.seed('group_order_shares', [{
    uuid, group_order_id: groupId, member_key: memberKey, member_name: memberKey, amount_cents: amount, currency: 'usd',
    status: 'paid', paid_at: '2026-06-15 12:00:00', stripe_payment_intent_id: `pi_${memberKey}_${uuid.slice(0, 8)}`, ...fields,
  }])
  return uuid
}

function paidShares(groupId: number) {
  return database.connection().query('SELECT uuid, amount_cents, stripe_payment_intent_id FROM group_order_shares WHERE group_order_id = ? ORDER BY id')
    .all(groupId) as Array<{ uuid: string, amount_cents: number, stripe_payment_intent_id: string }>
}

/** A Stripe that confirms every share's intent as succeeded, unless told otherwise. */
function stripeFor(groupId: number, override: (intent: Record<string, any>) => Record<string, any> = intent => intent) {
  const byIntent = new Map(paidShares(groupId).map(row => [row.stripe_payment_intent_id, row]))
  return async (id: string) => {
    const row = byIntent.get(id)
    if (!row)
      return null
    return override({
      id, status: 'succeeded', livemode: false, amount: row.amount_cents, amountReceived: row.amount_cents, currency: 'usd',
      metadata: { groupOrderId: String(groupId), groupShareUuid: row.uuid },
    }) as never
  }
}

describe('a paid split group', () => {
  test('settles when every share is paid, distinct, and adds up to the saved total', async () => {
    const { code, groupId } = await lockedGroup()
    share(groupId, 'c1', 1200)
    share(groupId, 'c2', 800)

    const settled = await paidGroupSettlement(code, host, stripeFor(groupId))

    if (!settled?.settlement)
      throw new Error('The group should settle')
    expect(settled.settlement.shares.map(row => row.amount_cents)).toEqual([1200, 800])
    expect(settled.input).toMatchObject({ groupCode: code, expectedTotalCents: TOTAL, lines: [] })
  })

  test('is not this buyer\'s to place when someone else asks', async () => {
    const { code, groupId } = await lockedGroup()
    share(groupId, 'c1', TOTAL)

    expect(await paidGroupSettlement(code, { visitorToken: 'someoneelsetoken12345', userId: null }, stripeFor(groupId))).toBeNull()
    expect(await paidGroupSettlement('NOSUCH', host, stripeFor(groupId))).toBeNull()
  })

  test('waits for the group to be locked', async () => {
    const { code, groupId } = await lockedGroup({ status: 'open' })
    share(groupId, 'c1', TOTAL)

    expect(await paidGroupSettlement(code, host, stripeFor(groupId))).toBeNull()
  })

  test.each([
    ['a share is still unpaid', [{ status: 'pending' }]],
    ['a share has no payment time', [{ paid_at: null }]],
    ['a share names no real member', [{ member_key: 'guest' }]],
    ['a share names no payment intent', [{ stripe_payment_intent_id: 'ch_charge' }]],
    ['a share is in another currency', [{ currency: 'eur' }]],
    ['a share is for nothing', [{ amount_cents: 0 }, { amount_cents: TOTAL }]],
  ] as const)('is refused when %s', async (_, overrides) => {
    const { code, groupId } = await lockedGroup()
    const half = overrides.length === 1 ? TOTAL / 2 : undefined
    share(groupId, 'c1', half ?? 0, overrides[0])
    share(groupId, 'c2', half ?? TOTAL, overrides[1] ?? {})

    expect(await paidGroupSettlement(code, host, stripeFor(groupId))).toBeNull()
  })

  test('is refused when the shares do not add up to the total, or two shares claim one payment', async () => {
    const short = await lockedGroup()
    share(short.groupId, 'c1', 1999)
    expect(await paidGroupSettlement(short.code, host, stripeFor(short.groupId))).toBeNull()
    database.truncate()

    const doubled = await lockedGroup()
    share(doubled.groupId, 'c1', 1000, { stripe_payment_intent_id: 'pi_same' })
    share(doubled.groupId, 'c2', 1000, { stripe_payment_intent_id: 'pi_same' })
    expect(await paidGroupSettlement(doubled.code, host, stripeFor(doubled.groupId))).toBeNull()
  })

  test.each([
    ['Stripe cannot find the payment', () => null],
    ['the payment is from the other mode', (intent: Record<string, any>) => ({ ...intent, livemode: true })],
    ['the payment has not succeeded', (intent: Record<string, any>) => ({ ...intent, status: 'requires_capture' })],
    ['the payment is in another currency', (intent: Record<string, any>) => ({ ...intent, currency: 'eur' })],
    ['the payment is for a different amount', (intent: Record<string, any>) => ({ ...intent, amount: intent.amount + 1, amountReceived: intent.amount + 1 })],
    ['part of the payment was never received', (intent: Record<string, any>) => ({ ...intent, amountReceived: intent.amount - 1 })],
    ['the payment was for another group', (intent: Record<string, any>) => ({ ...intent, metadata: { ...intent.metadata, groupOrderId: '999' } })],
    ['the payment was for another diner\'s share', (intent: Record<string, any>) => ({ ...intent, metadata: { ...intent.metadata, groupShareUuid: 'someone-else' } })],
  ] as const)('is refused when %s', async (_, override) => {
    const { code, groupId } = await lockedGroup()
    share(groupId, 'c1', TOTAL)

    expect(await paidGroupSettlement(code, host, stripeFor(groupId, override as never))).toBeNull()
  })
})

describe('the payments a placed group order records', () => {
  test('are one per diner, each linked back to the share it paid', async () => {
    const { code, groupId } = await lockedGroup()
    share(groupId, 'c1', 1200)
    share(groupId, 'c2', 800)
    const settled = await paidGroupSettlement(code, host, stripeFor(groupId))
    if (!settled?.settlement)
      throw new Error('The group should settle')
    const [orderId] = database.seed('orders', [{ uuid: crypto.randomUUID(), status: 'PENDING', order_type: 'PICKUP', total_amount: TOTAL, currency: 'USD' }])
    for (const id of [1, 2])
      database.connection().query('INSERT OR IGNORE INTO customers (id, name, email, avatar) VALUES (?, ?, ?, ?)').run(id, `Diner ${id}`, `diner-${id}-${crypto.randomUUID()}@example.invalid`, '')

    await recordGroupPayments(orderId!, settled.settlement)

    const links = await groupPaymentLinks(orderId!, groupId)
    expect(links.map(link => link.uuid).sort()).toEqual(paidShares(groupId).map(row => row.uuid).sort())
    const payment = database.connection().query('SELECT customer_id, amount, status, payment_provider, provider_captured_at FROM payments WHERE reference_number = ?')
      .get(paidShares(groupId)[0]!.uuid)
    expect(payment).toEqual({ customer_id: 1, amount: 1200, status: 'succeeded', payment_provider: 'stripe', provider_captured_at: Date.parse('2026-06-15T12:00:00Z') })
  })

  test('link nothing at all when any one diner\'s payment no longer matches its share', async () => {
    const { groupId } = await lockedGroup()
    const first = share(groupId, 'c1', 1200)
    share(groupId, 'c2', 800)
    const [orderId] = database.seed('orders', [{ uuid: crypto.randomUUID(), status: 'PENDING', order_type: 'PICKUP', total_amount: TOTAL, currency: 'USD' }])
    for (const [index, row] of paidShares(groupId).entries()) {
      const customer = database.seed('customers', [{ name: 'Diner', email: `${crypto.randomUUID()}@example.invalid`, avatar: '' }])[0]
      database.connection().query('UPDATE group_order_shares SET member_key = ? WHERE uuid = ?').run(`c${customer}`, row.uuid)
      database.seed('payments', [{
        uuid: crypto.randomUUID(), order_id: orderId, customer_id: customer, amount: row.amount_cents, currency: index ? 'USD' : 'usd', method: 'creditCard',
        status: 'succeeded', payment_provider: 'stripe', transaction_id: row.stripe_payment_intent_id, reference_number: row.uuid,
      }])
    }
    expect(await groupPaymentLinks(orderId!, groupId)).toHaveLength(2)

    database.connection().query('UPDATE payments SET amount = amount - 1 WHERE reference_number = ?').run(first)
    expect(await groupPaymentLinks(orderId!, groupId)).toEqual([])
  })
})

describe('a saved group checkout', () => {
  test('keeps the merchant it was priced for apart from the checkout itself', () => {
    const destination = { id: 3, businessId: 9, stripeAccountId: 'acct_1', country: 'US' }
    const saved = savedGroupCheckout(JSON.stringify({ currency: 'usd', merchantDestination: destination, placeBy: '2026-06-15T12:00:00Z' }))

    expect<unknown>(saved).toEqual({ merchantDestination: destination, placeBy: '2026-06-15T12:00:00Z', checkout: { currency: 'usd' } })
  })

  test('is placed only with the merchant account it was priced for', () => {
    const destination = { id: 3, businessId: 9, stripeAccountId: 'acct_1', country: 'US' }

    expect(sameGroupMerchant(undefined, undefined)).toBe(true)
    expect(sameGroupMerchant(destination as never, { ...destination } as never)).toBe(true)
    expect(sameGroupMerchant(undefined, destination as never)).toBe(false)
    expect(sameGroupMerchant(destination as never, undefined)).toBe(false)
    for (const changed of [{ id: 4 }, { businessId: 8 }, { stripeAccountId: 'acct_2' }, { country: 'DE' }])
      expect(sameGroupMerchant(destination as never, { ...destination, ...changed } as never)).toBe(false)
  })
})
