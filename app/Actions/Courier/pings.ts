import { shippings } from '@stacksjs/commerce'
import { distanceInMeters } from '@stacksjs/commerce/shippings/tracking/geo'
import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { publishTrackingChangeForStop } from '../Order/tracking-stream'

export const courierPingBatchLimit = 500
const MAX_REPORTED_SPEED_MPS = 45
const MAX_IMPLIED_SPEED_MPS = 55
const TELEPORT_MIN_DISTANCE_METERS = 150

// Only a recent fix can move the courier on the live map or change a stop.
export const livePositionMaxAge = 120_000

/**
 * How many days of courier positions are kept.
 *
 * A courier's movements are personal data, needed for a delivery and for a
 * while after it (a disputed drop, a late complaint), not indefinitely. The
 * housekeeping sweep deletes older fixes. `COURIER_PING_RETENTION_DAYS`
 * overrides the 30-day default, between 1 and 365.
 */
export function courierPingRetentionDays(): number {
  const configured = Number(process.env.COURIER_PING_RETENTION_DAYS)
  return Number.isFinite(configured) && configured >= 1 ? Math.min(365, Math.floor(configured)) : 30
}

/** Delete position fixes older than the retention period, a bounded batch at a time. */
export async function pruneCourierPings(now = new Date(), batchSize = 5000): Promise<number> {
  const cutoff = new Date(now.getTime() - courierPingRetentionDays() * 86_400_000).toISOString()
  const deleted = await db.unsafe(`
    DELETE FROM courier_pings WHERE id IN (
      SELECT id FROM courier_pings WHERE recorded_at < ? ORDER BY recorded_at LIMIT ?
    )
    RETURNING id
  `, [cutoff, batchSize]).execute() as unknown[]
  return deleted.length
}

export interface PingInput {
  latitude: number
  longitude: number
  accuracy?: number
  speed?: number
  heading?: number
  /** Milliseconds since the epoch, for a fix taken by the courier's device. */
  recordedAt?: number
}

type Position = Omit<PingInput, 'recordedAt'> & { recordedAt: string }

/**
 * Why a fix was not stored, as a code a client can act on. The routes
 * translate each into `courier_ping.<code>` for a person to read.
 */
export type PingRefusal = 'not_a_position' | 'out_of_range' | 'too_vague' | 'invalid_time' | 'off_shift'

export async function recordPing(courierId: number, input: PingInput): Promise<{ ok: true } | { ok: false, code: PingRefusal }> {
  const now = Date.now()
  const position = parsePosition(input, now, false)
  if (typeof position === 'string')
    return { ok: false, code: position }

  const { storedTimes, offShift } = await recordPositions(courierId, [position], now)
  if (offShift && !storedTimes.has(position.recordedAt))
    return { ok: false, code: 'off_shift' }
  return { ok: true }
}

export async function recordBatch(courierId: number, positions: PingInput[]): Promise<{ ok: true, accepted: number, rejected: number }> {
  const now = Date.now()
  const valid = positions.map(position => parsePosition(position, now, true)).filter(position => typeof position !== 'string')

  if (!valid.length)
    return { ok: true, accepted: 0, rejected: positions.length }

  const { storedTimes } = await recordPositions(courierId, valid, now)
  // A retry of an already stored timestamp is acknowledged like the original.
  const accepted = valid.filter(position => storedTimes.has(position.recordedAt)).length
  return { ok: true, accepted, rejected: positions.length - accepted }
}

async function recordPositions(courierId: number, positions: Position[], now: number): Promise<{ storedTimes: Set<string>, offShift: boolean }> {
  const distinct = new Map(positions.map(position => [position.recordedAt, position]))
  const ordered = [...distinct.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))
  const latest = ordered.at(-1)!

  const { stopId, storedTimes, offShift } = await db.transaction(async () => {
    const courier = await db.selectFrom('couriers').where('id', '=', courierId)
      .select(['last_ping_at', 'latitude', 'longitude', 'vehicle_type', 'status']).executeTakeFirstOrThrow() as {
        last_ping_at?: string | null
        latitude?: number | null
        longitude?: number | null
        vehicle_type?: string | null
        status?: string | null
      }
    // Off shift, a courier is not being tracked: only a fix taken during one
    // of their routes (a late replay of a run they were on) is kept.
    const offShift = courier.status === 'offline'
    const routes = await db.unsafe(`
      SELECT id, started_at, completed_at, status FROM delivery_routes
      WHERE courier_id = ? AND (status = 'active' OR (julianday(started_at) <= julianday(?) AND julianday(completed_at) >= julianday(?)))
      ORDER BY id DESC
    `, [courierId, latest.recordedAt, ordered[0]!.recordedAt]).execute() as Array<{
      id: number, started_at: string | null, completed_at: string | null, status: string
    }>
    const activeRoute = routes.find(route => route.status === 'active')
    const lastPing = parseSqlDateTime(courier.last_ping_at)?.valueOf() ?? Number.NaN
    const routeStart = parseSqlDateTime(activeRoute?.started_at)?.valueOf() ?? Number.NaN
    const known = await db.selectFrom('courier_pings').where('courier_id', '=', courierId)
      .where('recorded_at', 'in', [...distinct.keys()]).select('recorded_at').execute()
    const storedTimes = new Set(known.map(row => String(row.recorded_at)))
    let changedStop: number | null = null
    let prevLat = courier.latitude != null && Number.isFinite(Number(courier.latitude)) ? Number(courier.latitude) : null
    let prevLng = courier.longitude != null && Number.isFinite(Number(courier.longitude)) ? Number(courier.longitude) : null
    let prevTime = Number.isFinite(lastPing) ? lastPing : null
    const defaultSpeed = courier.vehicle_type === 'bicycle' || courier.vehicle_type === 'ebike' ? 3.9 : 6.7

    for (const position of ordered) {
      if (storedTimes.has(position.recordedAt))
        continue

      const time = Date.parse(position.recordedAt)
      // The route this fix was taken on, if any: one started by then and not
      // finished before it.
      const route = routes.find((route) => {
        const started = parseSqlDateTime(route.started_at)?.valueOf()
        const completed = parseSqlDateTime(route.completed_at)?.valueOf()
        return started !== undefined && time >= started && (route.status === 'active' || (completed !== undefined && time <= completed))
      })
      if (offShift && !route)
        continue

      // Reject physically impossible GPS jumps / spoofing spikes.
      if (prevLat !== null && prevLng !== null && prevTime !== null && time > prevTime) {
        const dist = distanceInMeters({ latitude: prevLat, longitude: prevLng }, { latitude: position.latitude, longitude: position.longitude })
        const dtMs = time - prevTime
        const dtSec = dtMs / 1000
        const impliedSpeed = dtSec > 0 ? dist / dtSec : Number.POSITIVE_INFINITY
        if (dist > 10_000 && dtMs < 1_000)
          continue
        if (dtMs >= 1_000 && dist > TELEPORT_MIN_DISTANCE_METERS && impliedSpeed > MAX_IMPLIED_SPEED_MPS)
          continue
        if ((position.speed ?? 0) <= 0.5 && dtMs >= 1_000 && dist >= 5 && impliedSpeed <= MAX_REPORTED_SPEED_MPS)
          position.speed = Math.max(impliedSpeed, defaultSpeed * 0.5)
      }
      if ((position.speed ?? 0) <= 0.5)
        position.speed = defaultSpeed

      prevLat = position.latitude
      prevLng = position.longitude
      prevTime = time

      const live = position === latest && time >= now - livePositionMaxAge
        && (!Number.isFinite(lastPing) || time > lastPing)
        && (!activeRoute || (Number.isFinite(routeStart) && time >= routeStart))
      if (live) {
        const result = await shippings.tracking.recordCourierPing({ courierId, ...position })
        changedStop = result.stopId
      }
      else {
        // A replay can arrive after handoff or after another route starts.
        await storeHistory(courierId, position, route?.id ?? null)
      }
      storedTimes.add(position.recordedAt)
    }

    return { stopId: changedStop, storedTimes, offShift }
  }, sqliteWriteOptions())

  await publishTrackingChangeForStop(stopId)
  return { storedTimes, offShift }
}

/** Store one past fix; a moment already stored for this courier is left as it is. */
async function storeHistory(courierId: number, position: Position, routeId: number | null): Promise<void> {
  const now = new Date().toISOString()
  await db.unsafe(`
    INSERT INTO courier_pings (uuid, courier_id, delivery_route_id, latitude, longitude, accuracy, speed, heading, recorded_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (courier_id, recorded_at) DO NOTHING
  `, [
    crypto.randomUUID(),
    courierId,
    routeId,
    position.latitude,
    position.longitude,
    position.accuracy ?? null,
    position.speed ?? null,
    position.heading ?? null,
    position.recordedAt,
    now,
    now,
  ]).execute()
}

function parsePosition(input: PingInput | null, now: number, timestampRequired: boolean): Position | PingRefusal {
  const { latitude, longitude, accuracy = 25, speed = 0, heading } = input ?? {}
  const time = input?.recordedAt ?? (timestampRequired ? NaN : now)

  if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude))
    return 'not_a_position'

  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0))
    return 'out_of_range'

  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 250)
    return 'too_vague'

  if (!Number.isSafeInteger(time) || time < 1 || time > now + 30_000)
    return 'invalid_time'

  return {
    latitude,
    longitude,
    accuracy,
    speed: Number.isFinite(speed) && speed >= 0 ? Math.min(MAX_REPORTED_SPEED_MPS, speed) : 0,
    heading: heading !== undefined && Number.isFinite(heading) && heading >= 0 && heading < 360 ? heading : undefined,
    recordedAt: new Date(time).toISOString(),
  }
}
