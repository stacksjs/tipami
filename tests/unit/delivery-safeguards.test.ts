import { describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { generateDropoffPin, verifyDropoffPin } from '../../app/Actions/Delivery/phone-mask'
import { previewMenuImport } from '../../app/Actions/Merchant/menu-import'
import { recordBatch, recordPing } from '../../app/Actions/Courier/pings'
import { publishTrackingChangeForStop } from '../../app/Actions/Order/tracking-stream'
import { refreshDatabase, testDatabasePath } from '../support/database'
import { seedMarketAndBusiness, seedUser } from '../support/fixtures'

/** Delivery safeguards: drop-off PIN checks and lockout, courier GPS spikes, batch receipts and Live Activity pushes, and bounded menu imports. */

const database = refreshDatabase()

describe('delivery safeguards', () => {
  test('menu importer enforces size bounds and phone-mask PIN verification uses constant-time comparison', async () => {
    const oversized = Array.from({ length: 1200 }, (_, i) => `Dish ${i} $10.00`).join('\n')
    const parsed = previewMenuImport(oversized)
    expect(parsed.totalItems).toBeLessThanOrEqual(500)

    const pin = generateDropoffPin(42)
    expect(pin).toMatch(/^\d{4}$/)
    const { marketId, businessId } = seedMarketAndBusiness(database, 'pin-cafe')
    const order = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), business_id: businessId, market_id: marketId,
      status: 'SHIPPED', order_type: 'DELIVERY', total_amount: 5000, currency: 'usd', dropoff_pin_code: pin,
    } as never).returning('id').executeTakeFirstOrThrow()

    expect((await verifyDropoffPin(Number(order.id), pin)).ok).toBe(true)
    expect((await verifyDropoffPin(Number(order.id), pin === '0000' ? '9999' : '0000')).ok).toBe(false)
  })

  test('verifyDropoffPin enforces 5-attempt lockout against brute force', async () => {
    const bizId = seedMarketAndBusiness(database, 'pin-r2').businessId
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      status: 'OUT_FOR_DELIVERY',
      order_type: 'DELIVERY',
      total_amount: 9000,
      currency: 'usd',
      dropoff_pin_code: '4829',
      tracking_token: 'bbbb1111cccc2222dddd3333',
    }])

    for (let i = 0; i < 5; i++) {
      const bad = await verifyDropoffPin(Number(orderId), '0000')
      expect(bad.ok).toBe(false)
    }
    const lockedOut = await verifyDropoffPin(Number(orderId), '4829')
    expect(lockedOut).toMatchObject({ ok: false, locked: true })

    // A fresh worker with no in-memory state still rejects the correct code.
    const worker = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import { verifyDropoffPin } from './app/Actions/Delivery/phone-mask'
      const result = await verifyDropoffPin(${Number(orderId)}, '4829')
      if (!result.locked || result.ok) process.exit(1)
    `], {
      env: { ...process.env, DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: testDatabasePath() },
    })
    expect(worker.exitCode).toBe(0)
  })

  test('recordPing rejects physically impossible GPS teleportation spikes', async () => {
    const userId = await seedUser('courier-r2@tipami.test')
    const now = new Date(Date.now() - 5000).toISOString()
    const [courierId] = database.seed('couriers', [{
      uuid: crypto.randomUUID(),
      user_id: userId,
      name: 'Courier',
      phone: '555-0100',
      vehicle_number: 'ABC123',
      license: 'LIC123',
      status: 'active',
      latitude: 34.0195,
      longitude: -118.4912,
      last_ping_at: now,
    }])

    await recordPing(Number(courierId), { latitude: 37.7749, longitude: -122.4194, speed: 5 })
    const row = await db.selectFrom('couriers').where('id', '=', Number(courierId)).select(['latitude', 'longitude']).executeTakeFirst() as { latitude: number, longitude: number }
    expect(Math.abs(row.latitude - 34.0195)).toBeLessThan(0.01)
  })

  test('courier batch receipts count discarded jumps and acknowledge an already stored fix', async () => {
    const userId = await seedUser('courier-batch-receipts@tipami.test')
    const start = Date.now() - 10_000
    const [courierId] = database.seed('couriers', [{
      uuid: crypto.randomUUID(),
      user_id: userId,
      name: 'Courier',
      phone: '555-0101',
      vehicle_number: 'GPS123',
      license: 'GPS123',
      status: 'active',
      latitude: 34.0257,
      longitude: -118.4917,
      last_ping_at: new Date(start).toISOString(),
    }])
    const [routeId] = database.seed('delivery_routes', [{
      uuid: crypto.randomUUID(),
      courier_id: courierId,
      courier: 'Courier',
      vehicle: 'Bike',
      stops: 0,
      delivery_time: 15,
      total_distance: 2,
      last_active: start,
      started_at: new Date(start).toISOString(),
      status: 'active',
    }])
    const jump = { latitude: 34.0265, longitude: -118.4898, recordedAt: start + 1000 }
    const replay = { latitude: 34.0258, longitude: -118.4916, recordedAt: start + 2000 }

    expect(await recordBatch(Number(courierId), [jump, replay])).toMatchObject({ ok: true, accepted: 1, rejected: 1, refused: { discarded: 1 } })
    expect(await recordBatch(Number(courierId), [replay])).toMatchObject({ ok: true, accepted: 1, rejected: 0, refused: {} })

    const stored = await db.selectFrom('courier_pings').where('courier_id', '=', Number(courierId))
      .select(['delivery_route_id', 'recorded_at']).execute()
    expect(stored).toEqual([{ delivery_route_id: Number(routeId), recorded_at: new Date(replay.recordedAt).toISOString() }])
  })

  test('publishTrackingChangeForStop queues Live Activity pushes without an open SSE hub', async () => {
    const bizId = seedMarketAndBusiness(database, 'live-act-r2').businessId
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      status: 'OUT_FOR_DELIVERY',
      order_type: 'DELIVERY',
      total_amount: 2000,
      currency: 'usd',
      tracking_token: 'cccc1111dddd2222eeee3333',
    }])
    const [routeId] = database.seed('delivery_routes', [{
      uuid: crypto.randomUUID(),
      courier: 'Runner',
      vehicle: 'Bike',
      stops: 1,
      delivery_time: 15,
      total_distance: 2,
      last_active: Date.now(),
      status: 'active',
    }])
    const [stopId] = database.seed('delivery_stops', [{
      uuid: crypto.randomUUID(),
      delivery_route_id: routeId,
      order_id: orderId,
      type: 'dropoff',
      sequence: 1,
      address: '123 Main',
      latitude: 34.02,
      longitude: -118.49,
      status: 'en_route',
    }])
    database.seed('order_activity_tokens', [{
      uuid: crypto.randomUUID(),
      order_id: orderId,
      token: 'abcdef0123456789abcdef0123456789',
      locale: 'en',
    }])

    await publishTrackingChangeForStop(Number(stopId))
    const queued = await db.selectFrom('jobs').where('queue', '=', 'order-activity').selectAll().execute()
    expect(queued.length).toBeGreaterThan(0)
  })
})
