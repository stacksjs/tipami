import { describe, expect, test } from 'bun:test'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { recordLoyaltyStamp } from '../../app/Actions/Loyalty/stamps'
import { configureLoyaltyProgram } from '../../app/Actions/Loyalty/rewards'
import { boardFor } from '../../app/Actions/Merchant/board'
import { kitchenTicketForOrder } from '../../app/Actions/Merchant/kitchen-ops'
import { quoteAdjustment } from '../../app/Actions/Order/adjustments'
import { trackOrder } from '../../app/Actions/Order/api'
import { recordOrderCancellation } from '../../app/Actions/Order/cancel'
import { listOrderIssues, reportOrderIssue } from '../../app/Actions/Order/issues'
import { placeOrder } from '../../app/Actions/Order/place'
import { proposeSubstitution, respondToSubstitution, substituteChoices, withdrawSubstitution } from '../../app/Actions/Order/substitutions'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * A dish the kitchen ran out of, and the money that follows the answer.
 *
 * Whatever is agreed, the buyer gets back exactly what they paid for the
 * difference: once, tax included, and never again through a problem report, a
 * cancellation or a later change.
 */

const database = refreshDatabase()
const buyer = { visitorToken: 'substitutionbuyer1234567', userId: null }
const stranger = { visitorToken: 'someotherbrowser1234567', userId: null }

function shop(taxMode: 'exclusive' | 'inclusive' = 'exclusive') {
  const [marketId] = database.seed('markets', [factory.market({ tax_mode: taxMode, default_tax_rate: 10 })])
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, market_id: marketId,
  })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const product = (name: string, price: number, extra = {}) => factory.product({ name, price, business_id: businessId, category_id: categoryId, ...extra })
  const [dish, side, soup, steak, gone] = database.seed('products', [
    product('Dish', 1000), product('Side', 400), product('Soup', 600, { allergens: '["celery"]' }), product('Steak', 3000), product('Gone', 500, { is_available: 0 }),
  ])
  return { businessId: businessId!, dish: dish!, side: side!, soup: soup!, steak: steak!, gone: gone! }
}

type Shop = ReturnType<typeof shop>

/** Two dishes and a side for pickup, paid by card or not at all. */
async function order(menu: Shop, options: { paid?: boolean, lines?: Array<{ productId: number, quantity: number }> } = {}) {
  const placed = await placeOrder({
    ...buyer, businessSlug: 'a-shop', fulfilment: 'pickup', tipCents: 0,
    lines: options.lines ?? [{ productId: menu.dish, quantity: 2 }, { productId: menu.side, quantity: 1 }],
  } as never)
  if (!placed.ok)
    throw new Error(placed.reason)
  const row = read(placed.orderId)
  if (options.paid)
    pay(placed.orderId, 'succeeded')
  const items = database.connection().query('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(placed.orderId) as Array<{ id: number }>
  return { id: placed.orderId, token: String(row.tracking_token), items: items.map(item => item.id) }
}

function pay(orderId: number, status: string) {
  const row = read(orderId)
  database.seed('payments', [{
    uuid: crypto.randomUUID(), order_id: orderId, customer_id: row.customer_id, amount: row.total_amount, currency: row.currency,
    method: 'creditCard', status, payment_provider: 'stripe', transaction_id: `pi_sub${orderId}`, reference_number: '',
  }])
}

const read = (orderId: number) => database.connection().query('SELECT * FROM orders WHERE id = ?').get(orderId) as Record<string, any>
const item = (id: number) => database.connection().query('SELECT product_id, product_name, price, quantity FROM order_items WHERE id = ?').get(id) as Record<string, any>
const total = (sql: string, id: number) => Number((database.connection().query(sql).get(id) as { cents: number | null }).cents ?? 0)
const credited = (orderId: number) => total('SELECT SUM(amount_cents) AS cents FROM store_credits WHERE order_id = ?', orderId)
const ledger = (orderId: number) => total('SELECT SUM(amount_cents) AS cents FROM ledger_entries WHERE order_id = ?', orderId)

async function ask(orderId: number, orderItemId: number, replacementProductId: number | null) {
  const asked = await proposeSubstitution({ businessSlug: 'a-shop', orderId, orderItemId, replacementProductId, note: 'Sorry!' })
  if (!asked.ok)
    throw new Error(asked.reason)
  return asked.substitution.uuid
}

async function agree(placed: { id: number, token: string }, orderItemId: number, replacementProductId: number | null) {
  const answer = await respondToSubstitution(placed.token, buyer, await ask(placed.id, orderItemId, replacementProductId), true)
  if (!answer.ok)
    throw new Error(answer.reason)
  return answer
}

describe('a paid order', () => {
  test('gives back what the swap saved with its tax, and keeps the amounts it was paid with', async () => {
    const menu = shop()
    const placed = await order(menu, { paid: true })
    const before = read(placed.id)
    const answer = await agree(placed, placed.items[0]!, menu.soup)

    // Two dishes, 4.00 cheaper each, plus 10% tax.
    expect(answer).toMatchObject({ creditIssuedCents: 880, substitution: { status: 'accepted', creditCents: 880, originalName: 'Dish', replacementName: 'Soup' } })
    expect(credited(placed.id)).toBe(880)
    expect(read(placed.id)).toMatchObject({ subtotal_cents: before.subtotal_cents, tax_amount: before.tax_amount, total_amount: before.total_amount })
    expect(item(placed.items[0]!)).toEqual({ product_id: menu.soup, product_name: 'Soup', price: 1000, quantity: 2 })

    // The food's share is the restaurant's, the tax goes back out of the tax held.
    assertDatabaseHas('ledger_entries', { order_id: placed.id, party_type: 'business', kind: 'adjustment', amount_cents: -800 })
    assertDatabaseHas('ledger_entries', { order_id: placed.id, party_type: 'tax', kind: 'adjustment', amount_cents: -80 })
    // Nothing has left yet: the platform holds the credit until the buyer spends it.
    assertDatabaseHas('ledger_entries', { order_id: placed.id, party_type: 'platform', kind: 'adjustment', amount_cents: 880 })
    expect(ledger(placed.id)).toBe(before.total_amount)
  })

  test('takes no tax out of the tax account where prices include it', async () => {
    const menu = shop('inclusive')
    const placed = await order(menu, { paid: true })
    expect(await agree(placed, placed.items[0]!, menu.soup)).toMatchObject({ creditIssuedCents: 800 })
    expect(database.connection().query(`SELECT party_type, amount_cents FROM ledger_entries WHERE order_id = ? AND external_reference LIKE 'substitution:%'`).all(placed.id))
      .toEqual([{ party_type: 'business', amount_cents: -800 }, { party_type: 'platform', amount_cents: 800 }])
  })

  test('gives back a discounted dish at the discounted price', async () => {
    const menu = shop()
    const placed = await order(menu, { paid: true })
    // Half off the food: 24.00 sold for 12.00, with 1.20 tax on it.
    const row = read(placed.id)
    database.connection().query('UPDATE orders SET discount_amount = 1200, tax_amount = 120, total_amount = 1200 + 120 + ? WHERE id = ?').run(row.service_fee_cents, placed.id)
    database.connection().query('UPDATE payments SET amount = (SELECT total_amount FROM orders WHERE id = ?) WHERE order_id = ?').run(placed.id, placed.id)
    const { creditIssuedCents } = await agree(placed, placed.items[0]!, null)
    // 20.00 of food bought for 10.00, and that food's share of the tax.
    expect(creditIssuedCents).toBeGreaterThanOrEqual(1000)
    expect(creditIssuedCents).toBeLessThanOrEqual(1100)
  })

  test('a problem report cannot be paid the same money again', async () => {
    const menu = shop()
    const placed = await order(menu, { paid: true })
    await agree(placed, placed.items[0]!, menu.soup)
    await agree(placed, placed.items[1]!, null)
    database.connection().query(`UPDATE orders SET status = 'DELIVERED' WHERE id = ?`).run(placed.id)

    const support = await listOrderIssues(placed.token, buyer)
    expect(support).toMatchObject({ reportableItems: [{ id: placed.items[0], name: 'Soup' }] })

    // Both soups missing: what is left of their price is 12.00, plus tax.
    const report = await reportOrderIssue(placed.token, buyer, {
      category: 'missing_item', affectedItems: [{ orderItemId: placed.items[0]!, quantity: 2 }], preferCredit: true,
    })
    expect(report).toMatchObject({ ok: true })
    const requested = total('SELECT SUM(requested_cents) AS cents FROM order_issues WHERE order_id = ?', placed.id)
    expect(requested).toBe(1320)
    // Everything given back adds up to the food and its tax, and no more.
    expect(880 + 440 + requested).toBe(2640)

    expect(await reportOrderIssue(placed.token, buyer, {
      category: 'missing_item', affectedItems: [{ orderItemId: placed.items[1]!, quantity: 1 }], preferCredit: true,
    })).toMatchObject({ ok: false })
  })

  test('cancelling takes the credit back and returns the restaurant its charge', async () => {
    const menu = shop()
    const placed = await order(menu, { paid: true })
    await agree(placed, placed.items[0]!, menu.soup)
    const business = () => total(`SELECT SUM(amount_cents) AS cents FROM ledger_entries WHERE order_id = ? AND party_type = 'business' AND kind = 'adjustment'`, placed.id)
    expect(business()).toBe(-800)

    await db.transaction(async () => await recordOrderCancellation(placed.id, null), sqliteWriteOptions())
    expect(business()).toBe(0)
    expect(credited(placed.id)).toBe(0)
  })

  test('can still be changed afterwards', async () => {
    const menu = shop()
    const placed = await order(menu, { paid: true })
    await agree(placed, placed.items[0]!, menu.soup)
    expect(await quoteAdjustment(placed.token, buyer, { kind: 'items', lines: [{ productId: menu.side, quantity: 1 }] })).toMatchObject({ ok: true })
  })

  test('earns no stamp once all of its food was given back', async () => {
    const menu = shop()
    await configureLoyaltyProgram('a-shop', { targetStamps: 3, rewardCents: 500, minOrderCents: 1000 })
    const placed = await order(menu, { paid: true })
    await agree(placed, placed.items[0]!, null)
    const row = read(placed.id)
    database.seed('order_issues', [{
      uuid: crypto.randomUUID(), order_id: placed.id, customer_id: row.customer_id, category: 'missing_item', affected_items_json: '[]',
      description: '', requested_cents: 440, approved_cents: 440, tax_refund_cents: 40, fee_refund_cents: 0,
      fault_party: 'merchant', resolution_type: 'credit', risk_score: 0, status: 'credit_issued',
    }])
    database.connection().query(`UPDATE orders SET status = 'DELIVERED' WHERE id = ?`).run(placed.id)
    expect(await recordLoyaltyStamp(placed.id)).toMatchObject({ awarded: false })
  })
})

describe('an order nobody has paid for yet', () => {
  test('is priced again with the replacement, and nothing is credited', async () => {
    const menu = shop()
    const placed = await order(menu)
    const before = read(placed.id)
    expect(await agree(placed, placed.items[0]!, menu.soup)).toMatchObject({ creditIssuedCents: 0 })

    const after = read(placed.id)
    expect(after.subtotal_cents).toBe(before.subtotal_cents - 800)
    expect(after.tax_amount).toBeLessThan(before.tax_amount)
    expect(after.subtotal_cents - after.discount_amount + after.service_fee_cents + after.tax_amount).toBe(after.total_amount)
    expect(ledger(placed.id)).toBe(after.total_amount)
    expect(item(placed.items[0]!)).toMatchObject({ product_name: 'Soup', price: 600 })
    assertDatabaseCount('store_credits', 0)
  })

  test('is not touched while a card payment for it is under way', async () => {
    const menu = shop()
    const placed = await order(menu)
    pay(placed.id, 'pending')
    expect(await proposeSubstitution({ businessSlug: 'a-shop', orderId: placed.id, orderItemId: placed.items[0]!, replacementProductId: null }))
      .toMatchObject({ ok: false, status: 409 })
  })

  test('is not repriced by an answer that arrives after the card payment began', async () => {
    const menu = shop()
    const placed = await order(menu)
    const uuid = await ask(placed.id, placed.items[0]!, menu.soup)
    pay(placed.id, 'pending')
    const before = read(placed.id)
    expect(await respondToSubstitution(placed.token, buyer, uuid, true)).toMatchObject({ ok: false, status: 409 })
    expect(read(placed.id).total_amount).toBe(before.total_amount)
    expect(item(placed.items[0]!).product_name).toBe('Dish')
  })
})

describe('asking', () => {
  test('offers only what is on the menu for the same price or less', async () => {
    const menu = shop()
    const placed = await order(menu)
    expect(await substituteChoices('a-shop', placed.id, placed.items[0]!)).toEqual([
      { id: menu.side, name: 'Side', priceCents: 400 },
      { id: menu.soup, name: 'Soup', priceCents: 600 },
    ])
    expect(await substituteChoices('another-shop', placed.id, placed.items[0]!)).toBeNull()
    for (const replacementProductId of [menu.steak, menu.gone, menu.dish])
      expect(await proposeSubstitution({ businessSlug: 'a-shop', orderId: placed.id, orderItemId: placed.items[0]!, replacementProductId })).toMatchObject({ ok: false, status: 422 })
  })

  test('never empties an order: that is a cancellation', async () => {
    const menu = shop()
    const placed = await order(menu, { paid: true })
    const first = await ask(placed.id, placed.items[0]!, null)
    const rest = () => proposeSubstitution({ businessSlug: 'a-shop', orderId: placed.id, orderItemId: placed.items[1]!, replacementProductId: null })
    expect(await rest()).toMatchObject({ ok: false, status: 409 })
    await respondToSubstitution(placed.token, buyer, first, false)
    expect(await rest()).toMatchObject({ ok: true })
  })

  test('is one question at a time, answered once, by the buyer', async () => {
    const menu = shop()
    const placed = await order(menu, { paid: true })
    const uuid = await ask(placed.id, placed.items[0]!, menu.soup)
    expect(await proposeSubstitution({ businessSlug: 'a-shop', orderId: placed.id, orderItemId: placed.items[0]!, replacementProductId: null })).toMatchObject({ ok: false, status: 409 })
    expect(await respondToSubstitution(placed.token, stranger, uuid, true)).toMatchObject({ ok: false, status: 403 })

    const answers = await Promise.all([true, true].map(accept => respondToSubstitution(placed.token, buyer, uuid, accept)))
    expect(answers.filter(answer => answer.ok)).toHaveLength(1)
    expect(credited(placed.id)).toBe(880)
  })

  test('names the dish on an order placed before names were kept on it', async () => {
    const menu = shop()
    const placed = await order(menu)
    database.connection().query('UPDATE order_items SET product_name = NULL WHERE order_id = ?').run(placed.id)
    await ask(placed.id, placed.items[0]!, menu.soup)
    assertDatabaseHas('order_substitutions', { order_id: placed.id, original_name: 'Dish' })
  })

  test('can be taken back until it is answered', async () => {
    const menu = shop()
    const placed = await order(menu, { paid: true })
    const uuid = await ask(placed.id, placed.items[0]!, menu.soup)
    expect(await withdrawSubstitution('another-shop', placed.id, uuid)).toMatchObject({ ok: false, status: 404 })
    expect(await withdrawSubstitution('a-shop', placed.id, uuid)).toEqual({ ok: true })
    expect(await respondToSubstitution(placed.token, buyer, uuid, true)).toMatchObject({ ok: false, status: 409 })
    expect(await withdrawSubstitution('a-shop', placed.id, uuid)).toMatchObject({ ok: false, status: 409 })
    expect((await trackOrder(placed.token, buyer))?.substitutions).toEqual([])
    await ask(placed.id, placed.items[0]!, null)
  })
})

test('the buyer, the board and the ticket all show the same answer', async () => {
  const menu = shop()
  const placed = await order(menu, { paid: true })
  const uuid = await ask(placed.id, placed.items[0]!, menu.soup)

  expect((await trackOrder(placed.token, buyer))?.substitutions).toMatchObject([{ uuid, status: 'proposed', originalName: 'Dish', replacementAllergens: ['celery'], note: 'Sorry!' }])
  // The tracking link alone does not say what the kitchen asked.
  expect((await trackOrder(placed.token, stranger))?.substitutions).toEqual([])
  const line = async () => (await boardFor('a-shop'))!.active.find(row => row.id === placed.id)!
  expect(await line()).toMatchObject({ canSubstitute: true, items: [{ name: 'Dish', substitution: { status: 'proposed' } }, { substitution: null }] })

  await respondToSubstitution(placed.token, buyer, uuid, true)
  await agree(placed, placed.items[1]!, null)
  expect(await line()).toMatchObject({ items: [{ name: 'Soup', substitution: { status: 'accepted', originalName: 'Dish' } }, { name: 'Side', substitution: { status: 'removed' } }] })
  expect((await trackOrder(placed.token, buyer))?.items.map(row => row.name)).toEqual(['Soup'])
  const ticket = await kitchenTicketForOrder('a-shop', placed.id)
  expect(ticket.ok && ticket.ticket.items.map(row => row.name)).toEqual(['Soup'])
})
