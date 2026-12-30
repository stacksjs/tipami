import { expect, setSystemTime, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { isCursorPaginator } from '@stacksjs/pagination'
import { collectSurplusPickup, verifySurplusPickup } from '../../app/Actions/Business/surplus'
import { recentReorderShortcuts } from '../../app/Actions/Order/reorder'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { factory } from '../support/database'
import { routeHarness } from '../support/route-harness'

const { database, get, post, rescuePickupDate, rescueTest, shopWithADish } = routeHarness()
const visitor = 'orderhistoryvisitor000001'
const buyer = { 'x-visitor': visitor }
const stranger = { 'x-visitor': 'orderhistoryvisitor000002' }

test('a receipt beyond page one is reachable by its buyer and older pages stay stable after a purchase', async () => {
  const { businessId } = shopWithADish()
  const customerId = await customerForVisitor(visitor)
  const purchase = () => ({
    uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId, status: 'DELIVERED',
    order_type: 'PICKUP', total_amount: 1499, currency: 'usd',
  })
  const ids = database.seed('orders', Array.from({ length: 102 }, purchase))
  database.connection().query("UPDATE orders SET status = 'PENDING', requires_checkout_payment = 1 WHERE id = ?").run(ids[0]!)
  const original = config.payment.stripe
  config.payment.stripe = { ...original, secretKey: 'sk_test_history', publishableKey: 'pk_test_history' }
  const { body } = await get(`/orders/mine?orderId=${ids[0]}`, buyer).finally(() => { config.payment.stripe = original })
  expect(isCursorPaginator(body)).toBe(true)
  expect(body.data).toHaveLength(100)
  expect(body.returningOrder).toMatchObject({ id: ids[0], canPay: true })
  expect(body.data.some((order: { id: number }) => order.id === ids[0])).toBe(false)
  database.seed('orders', [purchase()])
  const olderPath = `/orders/mine?cursor=${encodeURIComponent(body.next_cursor)}`
  const next = await get(olderPath, buyer)
  expect(next.body.data.map((order: { id: number }) => order.id)).toEqual([ids[1], ids[0]])
  expect(next.body.next_cursor).toBeNull()
  expect((await get(olderPath, stranger)).body.data).toEqual([])
  expect((await get(`/orders/mine?orderId=${ids[0]}`, stranger)).body.returningOrder).toBeNull()
  expect((await get('/orders/mine?cursor=invalid', buyer)).status).toBe(422)
})

test('recent shortcuts take three items from the newest eligible order for each kitchen', async () => {
  const { businessId } = shopWithADish()
  const customerId = await customerForVisitor(visitor)
  const [second, third] = database.seed('businesses', [
    factory.business({ slug: 'second', is_partner: 1 }),
    factory.business({ slug: 'paused', is_partner: 1, orders_paused_until: '2099-01-01T00:00:00Z' }),
  ])
  const ids = database.seed('orders', [second, ...Array(13).fill(businessId), third].map(id => ({
    uuid: crypto.randomUUID(), business_id: id, customer_id: customerId, status: 'DELIVERED', order_type: 'PICKUP',
    total_amount: 1500, currency: 'usd',
  })))
  database.seed('order_items', ids.flatMap(orderId => ['Bread', 'Egg', 'Jam', 'Butter'].map((name, index) => ({
    order_id: orderId, product_name: name, quantity: index + 1, price: 150,
  }))))
  const shortcuts = await recentReorderShortcuts({ visitorToken: visitor, userId: null })
  expect(shortcuts.map(row => row.orderId)).toEqual([ids[13], ids[0]])
  expect(shortcuts.map(row => row.itemSummary)).toEqual(['1x Bread, 2x Egg, 3x Jam', '1x Bread, 2x Egg, 3x Jam'])
})

function stock(remaining: number) {
  const { businessId } = shopWithADish()
  const [bagId] = database.seed('surplus_bags', [{
    uuid: crypto.randomUUID(), business_id: businessId, title: 'Evening Bread Bag', original_price_cents: 1200, rescue_price_cents: 400,
    quantity_total: 3, quantity_remaining: remaining, pickup_start: '17:30', pickup_end: '19:00', published_on: rescuePickupDate,
  }])
  return `/surplus/${bagId}/reserve`
}

for (const [locale, labels] of [
  ['de', ['ausverkauft', 'Nur noch 1', 'Nur noch 2']],
  ['nl', ['uitverkocht', 'Nog maar 1', 'Nog maar 2']],
] as const) {
  for (const remaining of [0, 1, 2]) {
    rescueTest(`stock feedback for ${remaining} remaining in ${locale}`, async () => {
      const result = await post(stock(remaining), { quantity: 3 }, { ...buyer, 'accept-language': locale })
      expect(result.status).toBe(409)
      expect(result.body).toMatchObject({ code: remaining ? 'low_stock' : 'sold_out', quantityRemaining: remaining })
      expect(result.body.message).toContain(labels[remaining]!)
    })
  }
}

rescueTest('the pickup deadline is enforced at collection and does not invalidate a completed retry', async () => {
  const path = stock(3)
  const [staff] = database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Alex', email: 'staff@example.invalid', password: 'fixture' }])
  const first = (await post(path, { quantity: 1 }, buyer)).body.data.reservation
  const second = (await post(path, { quantity: 1 }, stranger)).body.data.reservation
  const collect = (row: { id: number, pickupCode: string }) => collectSurplusPickup('a-shop', row.id, row.pickupCode, staff!)
  const collected = await collect(first)
  expect(collected.ok).toBe(true)
  expect((await verifySurplusPickup('a-shop', second.pickupCode)).ok).toBe(true)
  setSystemTime(new Date('2026-12-05T03:00:00Z'))
  expect(await verifySurplusPickup('a-shop', second.pickupCode)).toMatchObject({ ok: false, code: 'pickup_expired' })
  expect(await collect(second)).toMatchObject({ ok: false, code: 'pickup_expired' })
  expect(await collect(first)).toEqual(collected)
})
