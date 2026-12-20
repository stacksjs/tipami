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

export async function recordPing(courierId: number, input: PingInput): Promise<{ ok: boolean, reason?: string }> {
  const now = Date.now()
  const position = parsePosition(input, now, false)
  if (typeof position === 'string')
    return { ok: false, reason: position }

  await recordPositions(courierId, [position], now)
  return { ok: true }
}

export async function recordBatch(courierId: number, positions: PingInput[]): Promise<{ ok: true, accepted: number, rejected: number }> {
  const now = Date.now()
  const valid = positions.map(position => parsePosition(position, now, true)).filter(position => typeof position !== 'string')

  if (!valid.length)
    return { ok: true, accepted: 0, rejected: positions.length }

  const storedTimes = await recordPositions(courierId, valid, now)
  // A retry of an already stored timestamp is acknowledged like the original.
  const accepted = valid.filter(position => storedTimes.has(position.recordedAt)).length
  return { ok: true, accepted, rejected: positions.length - accepted }
}

async function recordPositions(courierId: number, positions: Position[], now: number): Promise<Set<string>> {
  const distinct = new Map(positions.map(position => [position.recordedAt, position]))
  const ordered = [...distinct.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))
  const latest = ordered.at(-1)!

  const { stopId, storedTimes } = await db.transaction(async () => {
    const courier = await db.selectFrom('couriers').where('id', '=', courierId)
      .select(['last_ping_at', 'latitude', 'longitude', 'vehicle_type']).executeTakeFirstOrThrow() as {
        last_ping_at?: string | null
        latitude?: number | null
        longitude?: number | null
        vehicle_type?: string | null
      }
    const routes = await db.unsafe(`
      SELECT id, started_at, completed_at, status FROM delivery_routes
      WHERE courier_id = ? AND (status = 'active' OR (started_at <= ? AND completed_at >= ?))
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
        const route = routes.find(route => route.started_at && position.recordedAt >= route.started_at
          && (route.status === 'active' || (route.completed_at && position.recordedAt <= route.completed_at)))
        await storeHistory(courierId, position, route?.id ?? null)
      }
      storedTimes.add(position.recordedAt)
    }

    return { stopId: changedStop, storedTimes }
  }, sqliteWriteOptions())

  await publishTrackingChangeForStop(stopId)
  return storedTimes
}

async function storeHistory(courierId: number, position: Position, routeId: number | null): Promise<void> {
  await db.insertInto('courier_pings').values({
    uuid: crypto.randomUUID(),
    courier_id: courierId,
    delivery_route_id: routeId,
    latitude: position.latitude,
    longitude: position.longitude,
    accuracy: position.accuracy,
    speed: position.speed,
    heading: position.heading,
    recorded_at: position.recordedAt,
  }).execute()
}

function parsePosition(input: PingInput | null, now: number, timestampRequired: boolean): Position | string {
  const { latitude, longitude, accuracy = 25, speed = 0, heading } = input ?? {}
  const time = input?.recordedAt ?? (timestampRequired ? NaN : now)

  if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude))
    return 'That is not a position.'

  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0))
    return 'That position is outside the supported range.'

  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 250)
    return 'Too vague to place. Stored positions have to mean something.'

  if (!Number.isSafeInteger(time) || time < 1 || time > now + 30_000)
    return 'That position needs a valid recording time.'

  return {
    latitude,
    longitude,
    accuracy,
    speed: Number.isFinite(speed) && speed >= 0 ? Math.min(MAX_REPORTED_SPEED_MPS, speed) : 0,
    heading: heading !== undefined && Number.isFinite(heading) && heading >= 0 && heading < 360 ? heading : undefined,
    recordedAt: new Date(time).toISOString(),
  }
}
