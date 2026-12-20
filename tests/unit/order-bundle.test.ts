import { describe, expect, test } from 'bun:test'
import { dispatchReadyDeliveries, respondToDeliveryOffer } from '../../app/Actions/Delivery/dispatch'
import { linkBundleAddOnOrder } from '../../app/Actions/Order/bundle'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * A bundled add-on is carried, not just discounted: it waits for its parent's
 * courier, joins that courier's trip, and the courier is paid for the stop
 * while Tipami covers the fee the buyer no longer pays.
 */

const database = refreshDatabase()
const visitor = 'bundlebuyervisitor123'
const buyer = { visitorToken: visitor, userId: null }

async function seedPair(parent: Record<string, unknown> = {}, addOn: Record<string, unknown> = {}) {
  const [marketId] = database.seed('markets', [factory.market({ slug: `bundle-${crypto.randomUUID().slice(0, 6)}` })])
  const customerId = await customerForVisitor(visitor, 'Bundle Buyer')
  const shop = (name: string) => database.seed('businesses', [factory.business({
    slug: `${name}-${crypto.randomUUID().slice(0, 6)}`, name, address: `1 ${name} St`, is_partner: 1, offers_delivery: 1,
    self_delivery: 0, market_id: marketId, latitude: 34.0195, longitude: -118.4912,
  })])[0]!
  const order = (businessId: number, overrides: Record<string, unknown>) => database.seed('orders', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, market_id: marketId, order_type: 'DELIVERY',
    merchant_delivery: 0, subtotal_cents: 2000, tax_amount: 0, delivery_fee: 400, service_fee_cents: 100, tip_amount: 300,
    total_amount: 2800, currency: 'usd', delivery_address: '10 Shared Door, Santa Monica', delivery_latitude: 34.0245,
    delivery_longitude: -118.4912, requires_checkout_payment: 1, created_at: new Date(Date.now() - 10 * 60_000).toISOString().slice(0, 19).replace('T', ' '),
    tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24), ...overrides,
  }])[0]!
  const parentId = order(shop('Bakery'), { status: 'PROCESSING', ...parent })
  const addOnId = order(shop('Florist'), { status: 'PENDING', ...addOn })
  for (const orderId of [parentId, addOnId]) {
    database.seed('ledger_entries', [
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: 1, kind: 'order_revenue', amount_cents: 2000, currency: 'usd' },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'platform', party_id: 0, kind: 'service_fee', amount_cents: 100, currency: 'usd' },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'courier', party_id: 0, kind: 'delivery_fee', amount_cents: 400, currency: 'usd' },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'courier', party_id: 0, kind: 'tip', amount_cents: 300, currency: 'usd' },
    ])
  }
  database.seed('payments', [{ uuid: crypto.randomUUID(), order_id: parentId, customer_id: customerId, amount: 2800, currency: 'usd',
    transaction_id: `pi_parent${parentId}`, payment_provider: 'stripe', method: 'creditCard', status: 'succeeded' }])
  return { marketId, parentId, addOnId }
}

function courierIn(marketId: number): number {
  const [userId] = database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Courier', email: `${crypto.randomUUID()}@example.invalid`, password: 'unused' }])
  const [courierId] = database.seed('couriers', [factory.courier({ user_id: userId })])
  database.seed('courier_markets', [{ courier_id: courierId, market_id: marketId }])
  return courierId!
}

function pendingOffers() {
  return database.connection().query(`SELECT id, order_id, courier_id FROM delivery_offers WHERE status = 'pending' ORDER BY id`)
    .all() as Array<{ id: number, order_id: number, courier_id: number }>
}

function routeStops(orderId: number) {
  return database.connection().query(`
    SELECT stop.order_id, stop.type FROM delivery_stops AS stop
    WHERE stop.delivery_route_id = (SELECT delivery_route_id FROM delivery_stops WHERE order_id = ? LIMIT 1)
    ORDER BY stop.sequence
  `).all(orderId) as Array<{ order_id: number, type: string }>
}

describe('linking an add-on to a delivery', () => {
  test('refuses a parent that is unpaid, gone, already picked up, or not at the same door', async () => {
    const unpaid = await seedPair()
    database.connection().query('DELETE FROM payments WHERE order_id = ?').run(unpaid.parentId)
    expect(await linkBundleAddOnOrder(unpaid.parentId, unpaid.addOnId, buyer)).toMatchObject({ ok: false, status: 409 })

    for (const status of ['CANCELLED', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      const pair = await seedPair({ status })
      expect(await linkBundleAddOnOrder(pair.parentId, pair.addOnId, buyer)).toMatchObject({ ok: false, status: 409 })
    }

    const unplaced = await seedPair({}, { delivery_latitude: null, delivery_longitude: null })
    expect(await linkBundleAddOnOrder(unplaced.parentId, unplaced.addOnId, buyer)).toMatchObject({ ok: false, status: 409 })

    const farAway = await seedPair({}, { delivery_latitude: 34.05 })
    expect(await linkBundleAddOnOrder(farAway.parentId, farAway.addOnId, buyer)).toMatchObject({ ok: false, status: 409 })

    const ownCourier = await seedPair({ merchant_delivery: 1 })
    expect(await linkBundleAddOnOrder(ownCourier.parentId, ownCourier.addOnId, buyer)).toMatchObject({ ok: false, status: 409 })

    const stale = await seedPair({ created_at: '2026-01-01 08:00:00' })
    expect(await linkBundleAddOnOrder(stale.parentId, stale.addOnId, buyer)).toMatchObject({ ok: false, status: 409 })

    expect(database.connection().query('SELECT COUNT(*) AS bundled FROM orders WHERE bundle_parent_order_id IS NOT NULL').get())
      .toEqual({ bundled: 0 })
  })

  test('waives the buyer fee while the courier keeps the stop and Tipami covers it', async () => {
    const { parentId, addOnId } = await seedPair()
    expect(await linkBundleAddOnOrder(parentId, addOnId, buyer)).toEqual({ ok: true, waivedDeliveryFeeCents: 400 })

    assertDatabaseHas('orders', { id: addOnId, bundle_parent_order_id: parentId, delivery_fee: 0, total_amount: 2400 })
    assertDatabaseHas('ledger_entries', { order_id: addOnId, party_type: 'courier', kind: 'delivery_fee', amount_cents: 400 })
    assertDatabaseHas('ledger_entries', { order_id: addOnId, party_type: 'platform', kind: 'adjustment', amount_cents: -400, description_key: 'bundled_delivery' })
    expect(database.connection().query('SELECT SUM(amount_cents) AS cents FROM ledger_entries WHERE order_id = ?').get(addOnId))
      .toEqual({ cents: 2400 })
  })
})

describe('carrying a bundled add-on', () => {
  test('rides on the parent courier trip instead of getting a courier of its own', async () => {
    const { marketId, parentId, addOnId } = await seedPair()
    expect((await linkBundleAddOnOrder(parentId, addOnId, buyer)).ok).toBe(true)
    database.connection().query(`UPDATE orders SET status = 'SHIPPED' WHERE id IN (?, ?)`).run(parentId, addOnId)
    courierIn(marketId)
    courierIn(marketId)

    await dispatchReadyDeliveries()
    expect(pendingOffers().map(offer => offer.order_id)).toEqual([parentId])

    const offer = pendingOffers()[0]!
    expect(await respondToDeliveryOffer(offer.id, offer.courier_id, true)).toMatchObject({ ok: true })
    expect(routeStops(parentId)).toEqual([
      { order_id: parentId, type: 'pickup' },
      { order_id: addOnId, type: 'pickup' },
      { order_id: parentId, type: 'dropoff' },
      { order_id: addOnId, type: 'dropoff' },
    ])
    expect(pendingOffers()).toEqual([])
    assertDatabaseHas('ledger_entries', { order_id: addOnId, party_type: 'courier', kind: 'delivery_fee', party_id: offer.courier_id })
  })

  test('joins the trip when the add-on is ready after the parent courier was assigned', async () => {
    const { marketId, parentId, addOnId } = await seedPair()
    expect((await linkBundleAddOnOrder(parentId, addOnId, buyer)).ok).toBe(true)
    database.connection().query(`UPDATE orders SET status = 'SHIPPED' WHERE id = ?`).run(parentId)
    database.connection().query(`UPDATE orders SET status = 'PROCESSING' WHERE id = ?`).run(addOnId)
    courierIn(marketId)

    await dispatchReadyDeliveries()
    const offer = pendingOffers()[0]!
    await respondToDeliveryOffer(offer.id, offer.courier_id, true)
    expect(routeStops(parentId)).toHaveLength(2)

    database.connection().query(`UPDATE orders SET status = 'SHIPPED' WHERE id = ?`).run(addOnId)
    await dispatchReadyDeliveries()
    expect(routeStops(parentId).map(stop => `${stop.order_id === parentId ? 'parent' : 'addOn'}:${stop.type}`))
      .toEqual(['parent:pickup', 'addOn:pickup', 'parent:dropoff', 'addOn:dropoff'])
  })

  test('gets its own courier, still paid for the stop, once the parent is cancelled', async () => {
    const { marketId, parentId, addOnId } = await seedPair()
    expect((await linkBundleAddOnOrder(parentId, addOnId, buyer)).ok).toBe(true)
    database.connection().query(`UPDATE orders SET status = 'SHIPPED' WHERE id = ?`).run(addOnId)
    courierIn(marketId)

    await dispatchReadyDeliveries()
    expect(pendingOffers()).toEqual([])

    database.connection().query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ?`).run(parentId)
    await dispatchReadyDeliveries()
    const offer = pendingOffers()[0]!
    expect(offer.order_id).toBe(addOnId)
    await respondToDeliveryOffer(offer.id, offer.courier_id, true)
    expect(routeStops(addOnId)).toEqual([{ order_id: addOnId, type: 'pickup' }, { order_id: addOnId, type: 'dropoff' }])
    assertDatabaseHas('ledger_entries', { order_id: addOnId, party_type: 'courier', kind: 'delivery_fee', amount_cents: 400, party_id: offer.courier_id })
    assertDatabaseHas('ledger_entries', { order_id: addOnId, party_type: 'platform', kind: 'adjustment', amount_cents: -400 })
  })
})
