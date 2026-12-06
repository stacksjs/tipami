import type { Coordinates } from '../Business/geo'
import { distanceInMeters } from '../Business/geo'
import type { CourierVehicleType } from '../Courier/vehicle-type'
import { isCourierVehicleType } from '../Courier/vehicle-type'

type Profile = 'car' | 'bike'
type Market = 'los-angeles' | 'nordrhein-westfalen'
export type RoadPoint = [latitude: number, longitude: number]

const endpoints: Record<Market, Record<Profile, string>> = {
  'los-angeles': { car: 'TIPAMI_OSRM_LA_CAR_URL', bike: 'TIPAMI_OSRM_LA_BIKE_URL' },
  'nordrhein-westfalen': { car: 'TIPAMI_OSRM_NRW_CAR_URL', bike: 'TIPAMI_OSRM_NRW_BIKE_URL' },
}

const profiles: Record<CourierVehicleType, Profile> = { bicycle: 'bike', motor_vehicle: 'car' }

export const roadRefreshMeters = 60
const requestTimeout = 1800
const retryInterval = 5000
const routeLifetime = 30_000
const maxEntries = 128
const maxResponseBytes = 128 * 1024
const ENGINE_FAIL_LIMIT = 3
const ENGINE_COOLDOWN_MS = 30_000
const engineCircuit = new Map<string, { failures: number, openUntil: number }>()

export function resetRoadRoutingState(): void {
  engineCircuit.clear()
  for (const entry of recentRoutes.values())
    clearTimeout(entry.expiry)
  recentRoutes.clear()
}

export function roadEngine(market: string, vehicleType: unknown): { origin: string, profile: Profile } | null {
  if ((market !== 'los-angeles' && market !== 'nordrhein-westfalen') || !isCourierVehicleType(vehicleType))
    return null

  const profile = profiles[vehicleType]
  try {
    const endpoint = new URL(process.env[endpoints[market][profile]] ?? '')
    const loopback = endpoint.hostname === '127.0.0.1' || endpoint.hostname === '[::1]'
    if (!loopback || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
      || endpoint.pathname !== '/' || endpoint.search || endpoint.hash)
      return null

    return { origin: endpoint.origin, profile }
  }
  catch {
    return null
  }
}

export interface RoadLeg {
  id: number
  from: Coordinates
  to: Coordinates
  origin: string
  profile: Profile
}

interface RoadRoute {
  coordinates: RoadPoint[]
  source: RoadLeg
}

interface PendingRoute {
  leg: RoadLeg
  requestedAt: number
  pending: boolean
  work: Promise<RoadRoute | null>
  expiry: ReturnType<typeof setTimeout>
}

const recentRoutes = new Map<string, PendingRoute>()

export function sameRoadLeg(first: RoadLeg, second: RoadLeg): boolean {
  return first.id === second.id && first.origin === second.origin && first.profile === second.profile
    && first.to.latitude === second.to.latitude && first.to.longitude === second.to.longitude
    && distanceInMeters(first.from, second.from) < roadRefreshMeters
}

export function coordinates(latitude: unknown, longitude: unknown): Coordinates | null {
  return typeof latitude === 'number' && typeof longitude === 'number'
    && Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? { latitude, longitude }
    : null
}

async function readGeometry(response: Response): Promise<RoadPoint[] | null> {
  if (!response.ok || !response.body)
    return null

  const reader = response.body.getReader()
  const buffer = new Uint8Array(maxResponseBytes)
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (length + value.byteLength > buffer.byteLength)
        return null
      buffer.set(value, length)
      length += value.byteLength
    }
  }
  finally {
    void reader.cancel().catch(() => {})
  }

  const payload = JSON.parse(new TextDecoder().decode(buffer.subarray(0, length)))
  const geometry = payload?.routes?.[0]?.geometry
  const points: unknown = geometry?.coordinates
  if (payload?.code !== 'Ok' || geometry?.type !== 'LineString' || !Array.isArray(points) || points.length < 2 || points.length > 4096)
    return null

  const line: RoadPoint[] = []
  for (const point of points) {
    if (!Array.isArray(point) || point.length !== 2 || !coordinates(point[1], point[0]))
      return null
    line.push([point[1], point[0]])
  }
  return line
}

async function requestRoad(leg: RoadLeg): Promise<RoadRoute | null> {
  const engineKey = `${leg.origin}/${leg.profile}`
  const circuit = engineCircuit.get(engineKey)
  if (circuit && circuit.openUntil > Date.now())
    return null

  const pair = [leg.from, leg.to].map(point => `${point.longitude.toFixed(6)},${point.latitude.toFixed(6)}`).join(';')
  const url = new URL(`/route/v1/${leg.profile}/${pair}`, leg.origin)
  url.search = 'overview=simplified&geometries=geojson&steps=false&generate_hints=false&skip_waypoints=true&radiuses=150;150'
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(requestTimeout) })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      recordEngineFailure(engineKey)
      return null
    }
    const line = await readGeometry(response)
    if (line) {
      engineCircuit.delete(engineKey)
      return { coordinates: line, source: leg }
    }
    return null
  }
  catch {
    recordEngineFailure(engineKey)
    // An engine failure must not interrupt the buyer's tracking snapshot.
    return null
  }
}

function recordEngineFailure(engineKey: string): void {
  const current = engineCircuit.get(engineKey) ?? { failures: 0, openUntil: 0 }
  current.failures += 1
  if (current.failures >= ENGINE_FAIL_LIMIT) {
    current.openUntil = Date.now() + ENGINE_COOLDOWN_MS
    current.failures = 0
  }
  engineCircuit.set(engineKey, current)
}

export function requestRoadRoute(leg: RoadLeg): Promise<RoadRoute | null> {
  const key = `${leg.origin}/${leg.profile}/${leg.id}/${leg.to.latitude},${leg.to.longitude}`
  const now = Date.now()
  const recent = recentRoutes.get(key)
  if (recent && recent.pending)
    return recent.work

  if (recent && sameRoadLeg(recent.leg, leg)) {
    if (now - recent.requestedAt < retryInterval)
      return recent.work
    return recent.work.then(route => route ?? startRoadRequest(key, leg))
  }
  return startRoadRequest(key, leg)
}

function startRoadRequest(key: string, leg: RoadLeg): Promise<RoadRoute | null> {
  // Recheck after a shared failed result before starting a retry.
  const latest = recentRoutes.get(key)
  if (latest?.pending)
    return latest.work

  if (latest) {
    clearTimeout(latest.expiry)
    recentRoutes.delete(key)
  }
  if (recentRoutes.size >= maxEntries) {
    // LRU eviction: evict the oldest settled entry instead of dropping new deliveries.
    let evicted = false
    for (const [oldKey, oldEntry] of recentRoutes) {
      if (!oldEntry.pending) {
        clearTimeout(oldEntry.expiry)
        recentRoutes.delete(oldKey)
        evicted = true
        break
      }
    }
    if (!evicted)
      return Promise.resolve(null)
  }

  const entry: PendingRoute = {
    leg,
    requestedAt: Date.now(),
    pending: true,
    work: requestRoad(leg).finally(() => { entry.pending = false }),
    expiry: setTimeout(() => recentRoutes.delete(key), routeLifetime),
  }
  entry.expiry.unref?.()
  recentRoutes.set(key, entry)
  return entry.work
}
