import { shippings } from '@stacksjs/commerce'
import { distanceInMeters } from '@stacksjs/commerce/shippings/tracking/geo'
import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { publishCourierPositionForStop, publishTrackingChangeForStop } from '../Order/tracking-stream'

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

type Position = Omit<PingInput, 'recordedAt'> & {
  recordedAt: string
  /** How far ahead of the server the phone's clock was, when a live fix's time was replaced. */
  clockSkewMs?: number
}

/**
 * Why a fix was not stored, as a code a client can act on. The routes
 * translate each into `courier_ping.<code>` for a person to read.
 *
 * `clock_ahead` is the one a client must not treat as final: the fix is real,
 * its timestamp is not. See the clock contract below.
 */
export type PingRefusal = 'not_a_position' | 'out_of_range' | 'too_vague' | 'invalid_time' | 'off_shift' | 'clock_ahead'

/** How far ahead of the server's clock a fix's time may be before it is a clock problem. */
export const MAX_CLOCK_AHEAD_MS = 30_000

/*
 * The clock contract between a courier's phone and this server.
 *
 * A phone's clock can be minutes off. Every fix carries the phone's time
 * (`recordedAt`, epoch milliseconds), and the server only shows a courier
 * live from a fix it believes is recent. So:
 *
 * 1. Every answer, accepted or refused, carries `serverTime`: the server's
 *    clock, epoch milliseconds, when it handled the request. A client keeps
 *    `offset = serverTime - (its clock when the answer arrived)` and stamps
 *    every later fix `recordedAt = its clock at the fix + offset`. That
 *    corrects a clock that is behind as well as one that is ahead; the server
 *    cannot tell a slow clock from an old fix, the phone can.
 * 2. A live fix (`POST /ping`) stamped more than MAX_CLOCK_AHEAD_MS in the
 *    future cannot be a real future: it was taken just now. It is stored at
 *    the time it arrived, and the answer says by how much the phone was ahead
 *    (`clockSkewMs`, positive when ahead).
 * 3. A queued fix (`POST /pings`) stamped in the future is refused with
 *    `clock_ahead`, counted in `refused.clock_ahead`, and is NOT done: the
 *    client re-stamps it with the offset from (1) and sends it again. Its
 *    real time is unknown to the server, and storing it at arrival would put
 *    a fix from minutes ago at the head of the path.
 * 4. Every other refusal is final, and a fix the server already holds is
 *    acknowledged as accepted, so a resend after a lost answer is harmless.
 */
export interface PingClock {
  serverTime: number
}

export async function recordPing(courierId: number, input: PingInput): Promise<
  | ({ ok: true, clockSkewMs?: number } & PingClock)
  | ({ ok: false, code: PingRefusal } & PingClock)
> {
  const now = Date.now()
  const position = parsePosition(input, now, false)
  if (typeof position === 'string')
    return { ok: false, code: position, serverTime: now }

  const { storedTimes, offShift } = await recordPositions(courierId, [position], now)
  if (offShift && !storedTimes.has(position.recordedAt))
    return { ok: false, code: 'off_shift', serverTime: now }
  return position.clockSkewMs === undefined
    ? { ok: true, serverTime: now }
    : { ok: true, serverTime: now, clockSkewMs: position.clockSkewMs }
}

export interface BatchReceipt extends PingClock {
  ok: true
  accepted: number
  rejected: number
  /** The rejected fixes by reason; a `clock_ahead` fix is to be re-stamped and resent. */
  refused: Partial<Record<PingRefusal | 'discarded', number>>
}

export async function recordBatch(courierId: number, positions: PingInput[]): Promise<BatchReceipt> {
  const now = Date.now()
  const parsed = positions.map(position => parsePosition(position, now, true, false))
  const valid = parsed.filter(position => typeof position !== 'string')
  const refused: BatchReceipt['refused'] = {}
  for (const result of parsed) {
    if (typeof result === 'string')
      refused[result] = (refused[result] ?? 0) + 1
  }

  if (!valid.length)
    return { ok: true, accepted: 0, rejected: positions.length, refused, serverTime: now }

  const { storedTimes, offShift } = await recordPositions(courierId, valid, now)
  // A retry of an already stored timestamp is acknowledged like the original.
  const accepted = valid.filter(position => storedTimes.has(position.recordedAt)).length
  // The rest of the valid fixes were dropped on purpose: off shift with no
  // run to file them under, or a physically impossible jump.
  const dropped = valid.length - accepted
  if (dropped > 0)
    refused[offShift ? 'off_shift' : 'discarded'] = dropped
  return { ok: true, accepted, rejected: positions.length - accepted, refused, serverTime: now }
}

async function recordPositions(courierId: number, positions: Position[], now: number): Promise<{ storedTimes: Set<string>, offShift: boolean }> {
  const distinct = new Map(positions.map(position => [position.recordedAt, position]))
  const ordered = [...distinct.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))
  const latest = ordered.at(-1)!

  const { stopId, stopChanged, storedTimes, offShift } = await db.transaction(async () => {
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
      SELECT id, started_at, completed_at, status, vehicle_type FROM delivery_routes
      WHERE courier_id = ? AND (status = 'active' OR (julianday(started_at) <= julianday(?) AND julianday(completed_at) >= julianday(?)))
      ORDER BY id DESC
    `, [courierId, latest.recordedAt, ordered[0]!.recordedAt]).execute() as Array<{
      id: number, started_at: string | null, completed_at: string | null, status: string, vehicle_type: string | null
    }>
    const activeRoute = routes.find(route => route.status === 'active')
    const lastPing = parseSqlDateTime(courier.last_ping_at)?.valueOf() ?? Number.NaN
    const routeStart = parseSqlDateTime(activeRoute?.started_at)?.valueOf() ?? Number.NaN
    const known = await db.selectFrom('courier_pings').where('courier_id', '=', courierId)
      .where('recorded_at', 'in', [...distinct.keys()]).select('recorded_at').execute()
    const storedTimes = new Set(known.map(row => String(row.recorded_at)))
    let changedStop: number | null = null
    // Whether the stop changed state (arrived, nearby), not only the courier's position.
    let stopChanged = false
    let prevLat = courier.latitude != null && Number.isFinite(Number(courier.latitude)) ? Number(courier.latitude) : null
    let prevLng = courier.longitude != null && Number.isFinite(Number(courier.longitude)) ? Number(courier.longitude) : null
    let prevTime = Number.isFinite(lastPing) ? lastPing : null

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

      // A replay may contain fixes from several assignments.
      const vehicle = route?.vehicle_type ?? courier.vehicle_type
      const defaultSpeed = vehicle === 'bicycle' || vehicle === 'ebike' ? 3.9 : 6.7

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
        const result = await shippings.tracking.recordCourierPing({
          courierId,
          latitude: position.latitude,
          longitude: position.longitude,
          accuracy: position.accuracy,
          speed: position.speed,
          heading: position.heading,
          recordedAt: position.recordedAt,
        })
        changedStop = result.stopId
        stopChanged = result.crossedArrival || result.crossedNearby
      }
      else {
        // A replay can arrive after handoff or after another route starts.
        await storeHistory(courierId, position, route?.id ?? null)
      }
      storedTimes.add(position.recordedAt)
    }

    return { stopId: changedStop, stopChanged, storedTimes, offShift }
  }, sqliteWriteOptions())

  if (stopChanged)
    await publishTrackingChangeForStop(stopId)
  else
    await publishCourierPositionForStop(stopId)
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

function parsePosition(input: PingInput | null, now: number, timestampRequired: boolean, live = true): Position | PingRefusal {
  const { latitude, longitude, accuracy = 25, speed = 0, heading } = input ?? {}
  let time = input?.recordedAt ?? (timestampRequired ? NaN : now)
  let clockSkewMs: number | undefined

  if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude))
    return 'not_a_position'

  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0))
    return 'out_of_range'

  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 250)
    return 'too_vague'

  if (!Number.isSafeInteger(time) || time < 1)
    return 'invalid_time'

  // A future time is the phone's clock, not the fix (the clock contract above).
  if (time > now + MAX_CLOCK_AHEAD_MS) {
    if (!live)
      return 'clock_ahead'
    clockSkewMs = time - now
    time = now
  }

  return {
    ...(clockSkewMs === undefined ? {} : { clockSkewMs }),
    latitude,
    longitude,
    accuracy,
    speed: Number.isFinite(speed) && speed >= 0 ? Math.min(MAX_REPORTED_SPEED_MPS, speed) : 0,
    heading: heading !== undefined && Number.isFinite(heading) && heading >= 0 && heading < 360 ? heading : undefined,
    recordedAt: new Date(time).toISOString(),
  }
}
