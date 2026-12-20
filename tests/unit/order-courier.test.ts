import { describe, expect, test } from 'bun:test'
import { orderCourier } from '../../app/Actions/Delivery/order-courier'
import { escapeHtml, isDeliverableEmail } from '../../app/Actions/Notify/email'
import { factory, refreshDatabase } from '../support/database'

/**
 * Which courier an order belongs to.
 *
 * The buyer's hand-off card and the order rating both ask, and used to ask
 * with two different queries: the rating fell back to any courier ever
 * assigned, including one who released the drop-off and never carried the food.
 */

const database = refreshDatabase()

function anOrder(): number {
  const [marketId] = database.seed('markets', [factory.market()])
  const [business] = database.seed('businesses', [factory.business({ slug: 'a-shop', name: 'A Shop', is_partner: 1, market_id: marketId })])
  const [order] = database.seed('orders', [{
    uuid: crypto.randomUUID(), business_id: business, status: 'SHIPPED', order_type: 'DELIVERY',
    total_amount: 1000, currency: 'eur', tracking_token: crypto.randomUUID().replaceAll('-', ''),
  }])
  return order!
}

function carriedBy(orderId: number, name: string, route: string, stop: string): number {
  const [courier] = database.seed('couriers', [factory.courier({ name })])
  const [routeId] = database.seed('delivery_routes', [{
    uuid: crypto.randomUUID(), courier: name, courier_id: courier, vehicle: 'Bike', stops: 1, delivery_time: 15,
    total_distance: 2, last_active: Date.now(), status: route,
  }])
  database.seed('delivery_stops', [{
    uuid: crypto.randomUUID(), delivery_route_id: routeId, order_id: orderId, type: 'dropoff', sequence: 1,
    address: '1 Main', latitude: 34.02, longitude: -118.49, status: stop,
  }])
  return courier!
}

describe('the courier on an order', () => {
  test('nobody before a drop-off is assigned', async () => {
    expect(await orderCourier(anOrder())).toBeNull()
  })

  test('the courier on the live route is carrying it', async () => {
    const order = anOrder()
    const courier = carriedBy(order, 'Rosa', 'active', 'en_route')

    expect(await orderCourier(order)).toMatchObject({ id: courier, name: 'Rosa', carrying: true })
  })

  test('the courier who completed the drop-off, even when a later route exists', async () => {
    const order = anOrder()
    const delivered = carriedBy(order, 'Rosa', 'completed', 'completed')
    carriedBy(order, 'Tomas', 'planned', 'pending')

    expect(await orderCourier(order)).toMatchObject({ id: delivered, name: 'Rosa', carrying: false })
  })

  test('a released or failed drop-off names nobody', async () => {
    const order = anOrder()
    carriedBy(order, 'Rosa', 'completed', 'skipped')
    carriedBy(order, 'Tomas', 'completed', 'failed')

    expect(await orderCourier(order)).toBeNull()

    const next = carriedBy(order, 'Priya', 'planned', 'pending')
    expect(await orderCourier(order)).toMatchObject({ id: next, name: 'Priya', carrying: true })
  })
})

describe('mail helpers', () => {
  test('reserved and malformed addresses are not delivered to', () => {
    expect(isDeliverableEmail('rosa@example.com')).toBe(true)
    expect(isDeliverableEmail(' Rosa@Example.com ')).toBe(true)
    for (const address of ['', '   ', 'no-at-sign', 'a@demo.tipami.invalid', 'a@tipami.test', 'a@site.example'])
      expect(isDeliverableEmail(address)).toBe(false)
  })

  test('html is escaped, and a missing value is empty', () => {
    expect(escapeHtml(`<a href="x">Tom & Jerry's</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;')
    expect(escapeHtml(undefined as unknown as string)).toBe('')
  })
})
