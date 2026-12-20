import { afterEach, describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { pruneCourierPings, recordBatch, recordPing } from '../../app/Actions/Courier/pings'
import { refreshDatabase } from '../support/database'

/**
 * A courier's position history: personal data, kept only while it is useful.
 *
 * Fixes are stored once per moment (a resent batch adds nothing), a courier
 * who is off shift is not tracked unless a fix belongs to one of their runs,
 * and the housekeeping sweep deletes what is older than the retention period.
 */
const database = refreshDatabase()

afterEach(() => {
  delete process.env.COURIER_PING_RETENTION_DAYS
})

function seedCourier(status: string, extra: Record<string, unknown> = {}): number {
  const [userId] = database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Courier', email: `${crypto.randomUUID()}@example.invalid`, password: 'unused' }])
  const [courierId] = database.seed('couriers', [{
    uuid: crypto.randomUUID(),
    user_id: userId,
    name: 'Courier',
    phone: '555-0100',
    vehicle_number: 'PING1',
    license: 'PING1',
    status,
    latitude: 34.0257,
    longitude: -118.4917,
    ...extra,
  }])
  return Number(courierId)
}

function pingsOf(courierId: number): Array<{ recorded_at: string, delivery_route_id: number | null }> {
  return database.connection()
    .query<{ recorded_at: string, delivery_route_id: number | null }, [number]>('SELECT recorded_at, delivery_route_id FROM courier_pings WHERE courier_id = ? ORDER BY recorded_at')
    .all(courierId)
}

describe('courier position history', () => {
  test('a moment is stored once, however often it is resent', async () => {
    const courierId = seedCourier('active')
    const start = Date.now() - 60_000
    const batch = [0, 1, 2].map(step => ({ latitude: 34.0257 + step * 0.0001, longitude: -118.4917, recordedAt: start + step * 5000 }))

    const [first, second] = await Promise.all([recordBatch(courierId, batch), recordBatch(courierId, batch)])

    expect(first.accepted).toBe(3)
    expect(second.accepted).toBe(3)
    expect(pingsOf(courierId)).toHaveLength(3)
  })

  test('the database refuses a second row for the same moment', () => {
    const courierId = seedCourier('active')
    const row = { uuid: crypto.randomUUID(), courier_id: courierId, latitude: 34, longitude: -118, recorded_at: '2026-12-01T10:00:00.000Z' }
    database.seed('courier_pings', [row])

    expect(() => database.seed('courier_pings', [{ ...row, uuid: crypto.randomUUID() }])).toThrow(/UNIQUE/)
  })

  test('an off-shift courier is not tracked', async () => {
    const courierId = seedCourier('offline')

    expect(await recordPing(courierId, { latitude: 34.03, longitude: -118.49 })).toMatchObject({ ok: false, code: 'off_shift' })
    expect(await recordBatch(courierId, [{ latitude: 34.03, longitude: -118.49, recordedAt: Date.now() - 10_000 }]))
      .toMatchObject({ ok: true, accepted: 0, rejected: 1, refused: { off_shift: 1 } })
    expect(pingsOf(courierId)).toEqual([])
    const courier = await db.selectFrom('couriers').where('id', '=', courierId).select(['latitude']).executeTakeFirstOrThrow()
    expect(Number(courier.latitude)).toBe(34.0257)
  })

  test('an off-shift courier\'s late replay of a finished run is still kept, on that run', async () => {
    const courierId = seedCourier('offline')
    const started = Date.now() - 3_600_000
    const completed = started + 1_800_000
    const [routeId] = database.seed('delivery_routes', [{
      uuid: crypto.randomUUID(),
      courier_id: courierId,
      courier: 'Courier',
      vehicle: 'Bike',
      stops: 0,
      delivery_time: 30,
      total_distance: 2,
      last_active: completed,
      // As SQLite writes it, with no zone: still the UTC instant it names.
      started_at: new Date(started).toISOString().replace('T', ' ').slice(0, 19),
      completed_at: new Date(completed).toISOString(),
      status: 'completed',
    }])

    const result = await recordBatch(courierId, [
      { latitude: 34.0258, longitude: -118.4916, recordedAt: started + 600_000 },
      { latitude: 34.0259, longitude: -118.4915, recordedAt: completed + 600_000 },
    ])

    expect(result).toMatchObject({ ok: true, accepted: 1, rejected: 1, refused: { off_shift: 1 } })
    expect(pingsOf(courierId)).toEqual([{ recorded_at: new Date(started + 600_000).toISOString(), delivery_route_id: Number(routeId) }])
  })

  test('the sweep deletes fixes older than the retention period', async () => {
    const courierId = seedCourier('active')
    const now = new Date('2026-12-20T12:00:00Z')
    database.seed('courier_pings', [
      { uuid: crypto.randomUUID(), courier_id: courierId, latitude: 34, longitude: -118, recorded_at: '2026-11-19T11:59:59.000Z' },
      { uuid: crypto.randomUUID(), courier_id: courierId, latitude: 34, longitude: -118, recorded_at: '2026-11-20T12:00:01.000Z' },
      { uuid: crypto.randomUUID(), courier_id: courierId, latitude: 34, longitude: -118, recorded_at: '2026-12-19T12:00:00.000Z' },
    ])

    expect(await pruneCourierPings(now)).toBe(1)
    expect(pingsOf(courierId).map(row => row.recorded_at)).toEqual(['2026-11-20T12:00:01.000Z', '2026-12-19T12:00:00.000Z'])

    process.env.COURIER_PING_RETENTION_DAYS = '7'
    expect(await pruneCourierPings(now)).toBe(1)
    expect(pingsOf(courierId).map(row => row.recorded_at)).toEqual(['2026-12-19T12:00:00.000Z'])
  })
})

describe('the clock contract', () => {
  test('every answer carries the server\'s time', async () => {
    const courierId = seedCourier('active')
    const before = Date.now()

    const live = await recordPing(courierId, { latitude: 34.0258, longitude: -118.4916 })
    const refused = await recordPing(courierId, { latitude: 0, longitude: 0 })
    const batch = await recordBatch(courierId, [{ latitude: 34.0259, longitude: -118.4915, recordedAt: before - 5000 }])

    for (const answer of [live, refused, batch]) {
      expect(answer.serverTime).toBeGreaterThanOrEqual(before)
      expect(answer.serverTime).toBeLessThanOrEqual(Date.now())
    }
    expect(refused).toMatchObject({ ok: false, code: 'out_of_range' })
  })

  test('a live fix from a phone whose clock is ahead is stored at arrival, and the skew reported', async () => {
    const courierId = seedCourier('active')
    const ahead = 5 * 60_000

    const answer = await recordPing(courierId, { latitude: 34.0258, longitude: -118.4916, recordedAt: Date.now() + ahead })

    expect(answer.ok).toBe(true)
    if (!answer.ok)
      return
    expect(answer.clockSkewMs).toBeGreaterThan(ahead - 1000)
    expect(answer.clockSkewMs).toBeLessThanOrEqual(ahead)
    const courier = await db.selectFrom('couriers').where('id', '=', courierId).select(['latitude', 'last_ping_at']).executeTakeFirstOrThrow()
    // It moved the courier: a fix stamped in the future used to be refused outright.
    expect(Number(courier.latitude)).toBe(34.0258)
    expect(Math.abs(Date.parse(String(courier.last_ping_at)) - answer.serverTime)).toBeLessThan(1000)
  })

  test('a queued fix stamped in the future is refused as clock_ahead, to be re-stamped and resent', async () => {
    const courierId = seedCourier('active')
    const now = Date.now()

    const answer = await recordBatch(courierId, [
      { latitude: 34.0258, longitude: -118.4916, recordedAt: now + 10 * 60_000 },
      { latitude: 34.0259, longitude: -118.4915, recordedAt: now - 20_000 },
    ])

    expect(answer).toMatchObject({ accepted: 1, rejected: 1, refused: { clock_ahead: 1 } })
    expect(pingsOf(courierId)).toHaveLength(1)
  })
})
