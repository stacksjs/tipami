import { db } from '@stacksjs/database'
import { storefrontOrigin } from '../Request/context'
import { distanceInMeters } from './geo'
import { geocodeReverse, geocodeSearch } from './geocoder'
import type { HeaderMapLike, Region } from './regions'
import {
  buildCustomRegion,
  countryDefaultsFor,
  detectLocationFromHeaders,
  GLOBAL_CITY_PRESETS,
  LOCATION_COOKIE,
  nearestFeaturedRegion,
  parseLocationCookie,
  REGIONS,
  serializeLocationCookie,
  slugifyCityName,
} from './regions'

export interface LocationOption {
  slug: string
  name: string
  countryCode: string
  countryName: string
  latitude: number
  longitude: number
  radiusMeters: number
  currency: string
  listingCount: number
  featured: boolean
  source: 'hub' | 'directory' | 'preset' | 'geocoder'
  subtitle: string
}

const GEOCODE_CACHE = new Map<string, { at: number, items: LocationOption[] }>()
const REVERSE_GEOCODE_CACHE = new Map<string, { at: number, region: Region }>()
const DIRECTORY_CITY_CACHE: { at: number, items: Array<{ city: string, count: number, latitude: number, longitude: number, currency: string, countryCode: string, marketSlug: string }> } = { at: 0, items: [] }
const GEOCODE_TTL_MS = 10 * 60_000
const DIRECTORY_CITY_TTL_MS = 60_000
const GEOCODE_MAX_ENTRIES = 500

function setBoundedCache<T>(map: Map<string, { at: number } & T>, key: string, value: { at: number } & T, maxEntries = GEOCODE_MAX_ENTRIES): void {
  if (map.has(key))
    map.delete(key)
  if (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest !== undefined)
      map.delete(oldest)
  }
  map.set(key, value)
}

async function directoryCitySummaries(): Promise<Array<{
  city: string
  count: number
  latitude: number
  longitude: number
  currency: string
  countryCode: string
  marketSlug: string
}>> {
  const now = Date.now()
  if (DIRECTORY_CITY_CACHE.items.length > 0 && now - DIRECTORY_CITY_CACHE.at < DIRECTORY_CITY_TTL_MS)
    return DIRECTORY_CITY_CACHE.items

  try {
    const rows = await db.unsafe(`
      SELECT
        b.city AS city,
        COUNT(*) AS total,
        AVG(b.latitude) AS avg_lat,
        AVG(b.longitude) AS avg_lng,
        COALESCE(m.currency, 'usd') AS currency,
        COALESCE(m.country_code, CASE WHEN LOWER(COALESCE(m.currency, 'usd')) = 'eur' THEN 'DE' ELSE 'US' END) AS country_code,
        COALESCE(m.slug, '') AS market_slug
      FROM businesses b
      LEFT JOIN markets m ON m.id = b.market_id
      WHERE b.deleted_at IS NULL
        AND b.city IS NOT NULL
        AND TRIM(b.city) != ''
      GROUP BY b.city, m.country_code, m.currency, m.slug
      ORDER BY total DESC
      LIMIT 120
    `).execute() as unknown as Array<Record<string, unknown>>

    const parsed = rows
      .map(r => ({
        city: String(r.city ?? '').trim(),
        count: Number(r.total ?? 0),
        latitude: Number(r.avg_lat ?? 0),
        longitude: Number(r.avg_lng ?? 0),
        currency: String(r.currency ?? 'usd').toLowerCase(),
        countryCode: String(r.country_code ?? 'US').toUpperCase(),
        marketSlug: String(r.market_slug ?? ''),
      }))
      .filter(r => r.city && r.count > 0 && Number.isFinite(r.latitude) && Number.isFinite(r.longitude))

    DIRECTORY_CITY_CACHE.at = now
    DIRECTORY_CITY_CACHE.items = parsed
    return parsed
  }
  catch {
    return []
  }
}

/** Clear in-memory town and reverse-geocode caches (used in tests). */
export function clearLocationGeocodeCache(): void {
  GEOCODE_CACHE.clear()
  REVERSE_GEOCODE_CACHE.clear()
}

const NON_TOWN_PLACE_TYPES = new Set(['address', 'poi', 'postcode'])

async function fetchRemoteCities(query: string, limit: number): Promise<LocationOption[]> {
  const key = `${query.toLowerCase()}:${limit}`
  const cached = GEOCODE_CACHE.get(key)
  if (cached && Date.now() - cached.at < GEOCODE_TTL_MS)
    return cached.items

  const { results } = await geocodeSearch(query, {
    limit: Math.min(8, limit),
    types: ['place'],
  }, 'location_search')

  const items: LocationOption[] = []
  for (const hit of results) {
    if (hit.placeType && NON_TOWN_PLACE_TYPES.has(hit.placeType))
      continue
    const props = (hit.properties ?? {}) as Record<string, unknown>
    const fallbackLabel = String(hit.text ?? '').split(',')[0]?.trim() ?? ''
    const name = String(props.name || props.city || props.town || props.village || props.municipality || fallbackLabel).trim()
    const latitude = Number(hit.center?.lat)
    const longitude = Number(hit.center?.lng)
    if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude))
      continue
    const countryCode = String(props.countrycode ?? props.country_code ?? props.countryCode ?? '').toUpperCase() || 'US'
    const defaults = countryDefaultsFor(countryCode)
    const countryName = String(props.country || defaults.countryName)
    const state = String(props.state ?? props.region ?? '').trim()
    const subtitle = [state, countryName].filter(Boolean).join(', ')
    items.push({
      slug: slugifyCityName(name),
      name,
      countryCode: defaults.countryCode,
      countryName,
      latitude: Number(latitude.toFixed(5)),
      longitude: Number(longitude.toFixed(5)),
      radiusMeters: 20_000,
      currency: defaults.currency,
      listingCount: 0,
      featured: false,
      source: 'geocoder',
      subtitle,
    })
  }

  if (items.length > 0)
    setBoundedCache(GEOCODE_CACHE, key, { at: Date.now(), items })
  return items
}

/**
 * Search any city or country worldwide:
 * 1. Tipami featured hubs (Los Angeles, Wuppertal, Gescher, Nottuln)
 * 2. Every city with real listings in the Tipami database
 * 3. Built-in global city presets (instant offline fallback)
 * 4. Live geocoding (MapsHQ when configured, then Photon and Nominatim) for any other town or city on Earth
 */
export async function searchLocations(rawQuery = '', options: { limit?: number, allowRemote?: boolean } = {}): Promise<LocationOption[]> {
  const limit = Math.max(1, Math.min(20, Math.round(options.limit ?? 10)))
  const query = String(rawQuery ?? '').trim()
  const needle = query.toLowerCase()
  const dbCities = await directoryCitySummaries()

  const results: LocationOption[] = []
  const seenKeys = new Set<string>()

  const pushUnique = (item: LocationOption) => {
    const key = `${slugifyCityName(item.name)}:${item.countryCode}`
    if (seenKeys.has(key))
      return
    seenKeys.add(key)
    results.push(item)
  }

  const countNear = (lat: number, lng: number, radiusMeters: number): number => {
    let total = 0
    for (const row of dbCities) {
      if (distanceInMeters({ latitude: lat, longitude: lng }, { latitude: row.latitude, longitude: row.longitude }) <= radiusMeters)
        total += row.count
    }
    return total
  }

  for (const hub of REGIONS) {
    const matches = !needle
      || hub.name.toLowerCase().includes(needle)
      || hub.slug.includes(needle)
      || hub.countryName.toLowerCase().includes(needle)
      || hub.countryCode.toLowerCase() === needle
    if (!matches)
      continue
    pushUnique({
      slug: hub.slug,
      name: hub.name,
      countryCode: hub.countryCode,
      countryName: hub.countryName,
      latitude: hub.latitude,
      longitude: hub.longitude,
      radiusMeters: hub.radiusMeters,
      currency: hub.currency,
      listingCount: countNear(hub.latitude, hub.longitude, hub.radiusMeters),
      featured: true,
      source: 'hub',
      subtitle: hub.countryName,
    })
  }

  for (const row of dbCities) {
    const defaults = countryDefaultsFor(row.countryCode)
    const matches = !needle
      || row.city.toLowerCase().includes(needle)
      || defaults.countryName.toLowerCase().includes(needle)
      || defaults.countryCode.toLowerCase() === needle
    if (!matches)
      continue
    pushUnique({
      slug: slugifyCityName(row.city),
      name: row.city,
      countryCode: defaults.countryCode,
      countryName: defaults.countryName,
      latitude: Number(row.latitude.toFixed(5)),
      longitude: Number(row.longitude.toFixed(5)),
      radiusMeters: 18_000,
      currency: row.currency,
      listingCount: row.count,
      featured: false,
      source: 'directory',
      subtitle: defaults.countryName,
    })
  }

  for (const preset of GLOBAL_CITY_PRESETS) {
    const defaults = countryDefaultsFor(preset.countryCode)
    const matches = !needle
      || preset.name.toLowerCase().includes(needle)
      || preset.slug.includes(needle)
      || defaults.countryName.toLowerCase().includes(needle)
      || preset.countryCode.toLowerCase() === needle
    if (!matches)
      continue
    pushUnique({
      slug: preset.slug,
      name: preset.name,
      countryCode: defaults.countryCode,
      countryName: defaults.countryName,
      latitude: preset.latitude,
      longitude: preset.longitude,
      radiusMeters: preset.radiusMeters ?? 20_000,
      currency: defaults.currency,
      listingCount: countNear(preset.latitude, preset.longitude, preset.radiusMeters ?? 20_000),
      featured: false,
      source: 'preset',
      subtitle: defaults.countryName,
    })
  }

  // Only call remote geocoder when user typed >= 2 chars and we have room for global matches.
  if (options.allowRemote !== false && needle.length >= 2 && results.length < limit) {
    const remote = await fetchRemoteCities(query, limit - results.length)
    for (const item of remote) {
      item.listingCount = countNear(item.latitude, item.longitude, item.radiusMeters)
      pushUnique(item)
    }
  }

  return results.slice(0, limit)
}

/**
 * Reverse-geocode visitor GPS coordinates (or inspect request headers/cookies)
 * into a concrete Region anywhere in the world.
 */
export async function detectVisitorLocation(options: {
  latitude?: number
  longitude?: number
  cookie?: string | null
  headers?: HeaderMapLike
  allowRemote?: boolean
}): Promise<{ region: Region, source: 'gps' | 'cookie' | 'headers' | 'default' }> {
  const lat = options.latitude
  const lng = options.longitude

  if (typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
    const nearest = nearestFeaturedRegion(lat, lng)
    if (nearest && nearest.distanceMeters <= 12_000)
      return { region: nearest.region, source: 'gps' }

    const revKey = `${lat.toFixed(3)},${lng.toFixed(3)}`
    const cachedReverse = REVERSE_GEOCODE_CACHE.get(revKey)
    if (cachedReverse && Date.now() - cachedReverse.at < GEOCODE_TTL_MS)
      return { region: cachedReverse.region, source: 'gps' }

    if (options.allowRemote !== false) {
      const { results } = await geocodeReverse({ lat, lng }, { limit: 1 }, 'location_reverse')
      const props = (results[0]?.properties ?? {}) as Record<string, unknown>
      const cityName = String(props.city || props.town || props.village || props.municipality || props.hamlet || props.name || '').trim()
      if (cityName) {
        const countryCode = String(props.countrycode ?? props.country_code ?? props.countryCode ?? '').trim() || undefined
        const countryName = typeof props.country === 'string' && props.country.trim() ? props.country.trim() : undefined
        const resolved = buildCustomRegion({
          name: cityName,
          countryCode,
          countryName,
          latitude: lat,
          longitude: lng,
          radiusMeters: 20_000,
        })
        setBoundedCache(REVERSE_GEOCODE_CACHE, revKey, { at: Date.now(), region: resolved })
        return { region: resolved, source: 'gps' }
      }
    }

    return {
      region: buildCustomRegion({
        name: nearest && nearest.distanceMeters <= 40_000 ? nearest.region.name : 'Nearby',
        latitude: lat,
        longitude: lng,
        radiusMeters: 20_000,
      }),
      source: 'gps',
    }
  }

  const saved = parseLocationCookie(options.cookie)
  if (saved) {
    const featured = saved.slug ? REGIONS.find(r => r.slug === saved.slug) : undefined
    if (featured && slugifyCityName(saved.name) === featured.slug)
      return { region: featured, source: 'cookie' }
    return {
      region: buildCustomRegion({
        slug: saved.slug,
        name: saved.name,
        countryCode: saved.countryCode,
        countryName: saved.countryName,
        latitude: saved.latitude,
        longitude: saved.longitude,
        radiusMeters: saved.radiusMeters ?? 20_000,
        currency: saved.currency,
      }),
      source: 'cookie',
    }
  }

  const fromHeaders = detectLocationFromHeaders(options.headers)
  if (fromHeaders)
    return { region: fromHeaders, source: 'headers' }

  return { region: REGIONS[0]!, source: 'default' }
}

/** Build the Set-Cookie header string persisting a visitor's chosen location. */
export function locationCookieHeader(region: Pick<Region, 'slug' | 'name' | 'countryCode' | 'countryName' | 'latitude' | 'longitude' | 'radiusMeters' | 'currency'>): string {
  const value = serializeLocationCookie({
    slug: region.slug,
    name: region.name,
    countryCode: region.countryCode,
    countryName: region.countryName,
    latitude: region.latitude,
    longitude: region.longitude,
    radiusMeters: region.radiusMeters,
    currency: region.currency,
  })
  const secure = storefrontOrigin().startsWith('https://') ? '; Secure' : ''
  return `${LOCATION_COOKIE}=${value}; Path=/; Max-Age=2592000; SameSite=Lax${secure}`
}
