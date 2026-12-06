/**
 * Global city and country location engine for Tipami.
 *
 * Tipami ships with richly populated seed hubs (Los Angeles / Santa Monica,
 * Wuppertal, Gescher, and Nottuln), while working for ANY city and country
 * worldwide via URL coordinates, saved visitor location cookies, CDN/proxy
 * geolocation headers, browser GPS, or OpenStreetMap geocoding.
 */

import { distanceInMeters } from './geo'

export interface RegionBox {
  south: number
  west: number
  north: number
  east: number
}

export interface Region {
  /** Used in `?region=` and as the seed's region tag on a business. */
  slug: string
  name: string
  /** The market slug in `markets`, which carries currency, tax and timezone. */
  market: string
  /** ISO-4217 lowercase currency code (e.g. 'usd', 'eur', 'gbp', 'jpy'). */
  currency: string
  /** The language somebody in this region most likely reads. */
  locale: string
  /** ISO-3166-1 alpha-2 country code (e.g. 'US', 'DE', 'NL', 'GB', 'JP'). */
  countryCode: string
  /** Human-readable country name. */
  countryName: string
  /** IANA timezone identifier for opening-hours evaluation. */
  timezone: string
  latitude: number
  longitude: number
  /** How far the listing pages look from this centre. */
  radiusMeters: number
  /** Bounding box for OpenStreetMap Overpass queries and map fitting. */
  box: RegionBox
  /** Fallback city label when OSM omits `addr:city`. */
  cityFallback: string
  /** House number placement for local address formatting. */
  addressStyle: 'number-first' | 'street-first'
  /** True when dynamically resolved from visitor GPS, headers, or global city search. */
  isCustom?: boolean
}

export interface CountryDefaults {
  countryCode: string
  countryName: string
  currency: string
  locale: string
  timezone: string
  addressStyle: 'number-first' | 'street-first'
}

export interface SavedVisitorLocation {
  slug?: string
  name: string
  countryCode: string
  countryName?: string
  latitude: number
  longitude: number
  radiusMeters?: number
  currency?: string
}

export const LOCATION_COOKIE = 'tipami_location'

const CURRENCY_SYMBOLS: Record<string, string> = {
  usd: '$',
  eur: '€',
  gbp: '£',
  chf: 'CHF ',
  jpy: '¥',
  cad: 'CA$',
  aud: 'A$',
  nzd: 'NZ$',
  mxn: 'MX$',
  brl: 'R$',
  sek: 'kr ',
  nok: 'kr ',
  dkk: 'kr ',
  pln: 'zł ',
  czk: 'Kč ',
  inr: '₹',
  krw: '₩',
  sgd: 'S$',
  hkd: 'HK$',
}

const COUNTRY_DEFAULTS: Record<string, CountryDefaults> = {
  US: { countryCode: 'US', countryName: 'United States', currency: 'usd', locale: 'en', timezone: 'America/Los_Angeles', addressStyle: 'number-first' },
  DE: { countryCode: 'DE', countryName: 'Germany', currency: 'eur', locale: 'de', timezone: 'Europe/Berlin', addressStyle: 'street-first' },
  NL: { countryCode: 'NL', countryName: 'Netherlands', currency: 'eur', locale: 'nl', timezone: 'Europe/Amsterdam', addressStyle: 'street-first' },
  BE: { countryCode: 'BE', countryName: 'Belgium', currency: 'eur', locale: 'nl', timezone: 'Europe/Brussels', addressStyle: 'street-first' },
  AT: { countryCode: 'AT', countryName: 'Austria', currency: 'eur', locale: 'de', timezone: 'Europe/Vienna', addressStyle: 'street-first' },
  CH: { countryCode: 'CH', countryName: 'Switzerland', currency: 'chf', locale: 'de', timezone: 'Europe/Zurich', addressStyle: 'street-first' },
  GB: { countryCode: 'GB', countryName: 'United Kingdom', currency: 'gbp', locale: 'en', timezone: 'Europe/London', addressStyle: 'number-first' },
  IE: { countryCode: 'IE', countryName: 'Ireland', currency: 'eur', locale: 'en', timezone: 'Europe/Dublin', addressStyle: 'number-first' },
  FR: { countryCode: 'FR', countryName: 'France', currency: 'eur', locale: 'en', timezone: 'Europe/Paris', addressStyle: 'number-first' },
  ES: { countryCode: 'ES', countryName: 'Spain', currency: 'eur', locale: 'en', timezone: 'Europe/Madrid', addressStyle: 'street-first' },
  IT: { countryCode: 'IT', countryName: 'Italy', currency: 'eur', locale: 'en', timezone: 'Europe/Rome', addressStyle: 'street-first' },
  PT: { countryCode: 'PT', countryName: 'Portugal', currency: 'eur', locale: 'en', timezone: 'Europe/Lisbon', addressStyle: 'street-first' },
  DK: { countryCode: 'DK', countryName: 'Denmark', currency: 'dkk', locale: 'en', timezone: 'Europe/Copenhagen', addressStyle: 'street-first' },
  SE: { countryCode: 'SE', countryName: 'Sweden', currency: 'sek', locale: 'en', timezone: 'Europe/Stockholm', addressStyle: 'street-first' },
  NO: { countryCode: 'NO', countryName: 'Norway', currency: 'nok', locale: 'en', timezone: 'Europe/Oslo', addressStyle: 'street-first' },
  PL: { countryCode: 'PL', countryName: 'Poland', currency: 'pln', locale: 'en', timezone: 'Europe/Warsaw', addressStyle: 'street-first' },
  CZ: { countryCode: 'CZ', countryName: 'Czechia', currency: 'czk', locale: 'en', timezone: 'Europe/Prague', addressStyle: 'street-first' },
  CA: { countryCode: 'CA', countryName: 'Canada', currency: 'cad', locale: 'en', timezone: 'America/Toronto', addressStyle: 'number-first' },
  AU: { countryCode: 'AU', countryName: 'Australia', currency: 'aud', locale: 'en', timezone: 'Australia/Sydney', addressStyle: 'number-first' },
  NZ: { countryCode: 'NZ', countryName: 'New Zealand', currency: 'nzd', locale: 'en', timezone: 'Pacific/Auckland', addressStyle: 'number-first' },
  JP: { countryCode: 'JP', countryName: 'Japan', currency: 'jpy', locale: 'en', timezone: 'Asia/Tokyo', addressStyle: 'street-first' },
  KR: { countryCode: 'KR', countryName: 'South Korea', currency: 'krw', locale: 'en', timezone: 'Asia/Seoul', addressStyle: 'street-first' },
  SG: { countryCode: 'SG', countryName: 'Singapore', currency: 'sgd', locale: 'en', timezone: 'Asia/Singapore', addressStyle: 'number-first' },
  MX: { countryCode: 'MX', countryName: 'Mexico', currency: 'mxn', locale: 'en', timezone: 'America/Mexico_City', addressStyle: 'street-first' },
  BR: { countryCode: 'BR', countryName: 'Brazil', currency: 'brl', locale: 'en', timezone: 'America/Sao_Paulo', addressStyle: 'street-first' },
  IN: { countryCode: 'IN', countryName: 'India', currency: 'inr', locale: 'en', timezone: 'Asia/Kolkata', addressStyle: 'number-first' },
}

export function countryDefaultsFor(countryCode?: string | null): CountryDefaults {
  const code = String(countryCode ?? '').trim().toUpperCase()
  if (code && COUNTRY_DEFAULTS[code])
    return COUNTRY_DEFAULTS[code]!
  return {
    countryCode: code || 'US',
    countryName: code || 'Global',
    currency: 'usd',
    locale: 'en',
    timezone: 'UTC',
    addressStyle: 'number-first',
  }
}

export function slugifyCityName(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'custom'
}

export function boxAround(latitude: number, longitude: number, radiusMeters: number): RegionBox {
  const latDelta = Math.max(0.03, Math.min(1.5, radiusMeters / 111_320))
  const cosLat = Math.max(0.2, Math.cos((latitude * Math.PI) / 180))
  const lngDelta = Math.max(0.04, Math.min(2.0, radiusMeters / (111_320 * cosLat)))
  return {
    south: Number((latitude - latDelta).toFixed(4)),
    west: Number((longitude - lngDelta).toFixed(4)),
    north: Number((latitude + latDelta).toFixed(4)),
    east: Number((longitude + lngDelta).toFixed(4)),
  }
}

export const REGIONS: Region[] = [
  {
    slug: 'los-angeles',
    name: 'Los Angeles',
    market: 'los-angeles',
    currency: 'usd',
    locale: 'en',
    countryCode: 'US',
    countryName: 'United States',
    timezone: 'America/Los_Angeles',
    latitude: 34.0195,
    longitude: -118.4912,
    radiusMeters: 200_000,
    box: { south: 33.975, west: -118.52, north: 34.06, east: -118.42 },
    cityFallback: 'Santa Monica',
    addressStyle: 'number-first',
  },
  {
    slug: 'wuppertal',
    name: 'Wuppertal',
    market: 'nordrhein-westfalen',
    currency: 'eur',
    locale: 'de',
    countryCode: 'DE',
    countryName: 'Germany',
    timezone: 'Europe/Berlin',
    latitude: 51.2562,
    longitude: 7.1508,
    radiusMeters: 20_000,
    box: { south: 51.195, west: 7.02, north: 51.315, east: 7.30 },
    cityFallback: 'Wuppertal',
    addressStyle: 'street-first',
  },
  {
    slug: 'gescher',
    name: 'Gescher',
    market: 'nordrhein-westfalen',
    currency: 'eur',
    locale: 'de',
    countryCode: 'DE',
    countryName: 'Germany',
    timezone: 'Europe/Berlin',
    latitude: 51.9556,
    longitude: 7.0053,
    radiusMeters: 18_000,
    box: { south: 51.885, west: 6.88, north: 52.03, east: 7.13 },
    cityFallback: 'Gescher',
    addressStyle: 'street-first',
  },
  {
    slug: 'nottuln',
    name: 'Nottuln',
    market: 'nordrhein-westfalen',
    currency: 'eur',
    locale: 'de',
    countryCode: 'DE',
    countryName: 'Germany',
    timezone: 'Europe/Berlin',
    latitude: 51.9286,
    longitude: 7.3536,
    radiusMeters: 18_000,
    box: { south: 51.875, west: 7.22, north: 51.995, east: 7.49 },
    cityFallback: 'Nottuln',
    addressStyle: 'street-first',
  },
]

/**
 * Additional global cities resolvable by slug or offline autocomplete.
 * Visitors can also pick ANY other city on Earth via coordinates or live geocoding.
 */
export const GLOBAL_CITY_PRESETS: Array<{
  slug: string
  name: string
  countryCode: string
  latitude: number
  longitude: number
  radiusMeters?: number
  market?: string
}> = [
  { slug: 'santa-monica', name: 'Santa Monica', countryCode: 'US', latitude: 34.0195, longitude: -118.4912, radiusMeters: 18_000, market: 'los-angeles' },
  { slug: 'venice', name: 'Venice', countryCode: 'US', latitude: 33.985, longitude: -118.4695, radiusMeters: 15_000, market: 'los-angeles' },
  { slug: 'muenster', name: 'Münster', countryCode: 'DE', latitude: 51.9607, longitude: 7.6261, radiusMeters: 25_000, market: 'nordrhein-westfalen' },
  { slug: 'coesfeld', name: 'Coesfeld', countryCode: 'DE', latitude: 51.9462, longitude: 7.1674, radiusMeters: 20_000, market: 'nordrhein-westfalen' },
  { slug: 'solingen', name: 'Solingen', countryCode: 'DE', latitude: 51.1652, longitude: 7.0845, radiusMeters: 20_000, market: 'nordrhein-westfalen' },
  { slug: 'duesseldorf', name: 'Düsseldorf', countryCode: 'DE', latitude: 51.2277, longitude: 6.7735, radiusMeters: 25_000, market: 'nordrhein-westfalen' },
  { slug: 'cologne', name: 'Cologne', countryCode: 'DE', latitude: 50.9375, longitude: 6.9603, radiusMeters: 25_000, market: 'nordrhein-westfalen' },
  { slug: 'berlin', name: 'Berlin', countryCode: 'DE', latitude: 52.52, longitude: 13.405, radiusMeters: 25_000, market: 'berlin' },
  { slug: 'munich', name: 'Munich', countryCode: 'DE', latitude: 48.1351, longitude: 11.582, radiusMeters: 25_000 },
  { slug: 'hamburg', name: 'Hamburg', countryCode: 'DE', latitude: 53.5511, longitude: 9.9937, radiusMeters: 25_000 },
  { slug: 'amsterdam', name: 'Amsterdam', countryCode: 'NL', latitude: 52.3676, longitude: 4.9041, radiusMeters: 20_000, market: 'amsterdam' },
  { slug: 'rotterdam', name: 'Rotterdam', countryCode: 'NL', latitude: 51.9244, longitude: 4.4777, radiusMeters: 20_000, market: 'amsterdam' },
  { slug: 'utrecht', name: 'Utrecht', countryCode: 'NL', latitude: 52.0907, longitude: 5.1214, radiusMeters: 20_000, market: 'amsterdam' },
  { slug: 'london', name: 'London', countryCode: 'GB', latitude: 51.5072, longitude: -0.1276, radiusMeters: 25_000 },
  { slug: 'paris', name: 'Paris', countryCode: 'FR', latitude: 48.8566, longitude: 2.3522, radiusMeters: 20_000 },
  { slug: 'barcelona', name: 'Barcelona', countryCode: 'ES', latitude: 41.3874, longitude: 2.1686, radiusMeters: 20_000 },
  { slug: 'rome', name: 'Rome', countryCode: 'IT', latitude: 41.9028, longitude: 12.4964, radiusMeters: 20_000 },
  { slug: 'zurich', name: 'Zurich', countryCode: 'CH', latitude: 47.3769, longitude: 8.5417, radiusMeters: 20_000 },
  { slug: 'vienna', name: 'Vienna', countryCode: 'AT', latitude: 48.2082, longitude: 16.3738, radiusMeters: 20_000 },
  { slug: 'copenhagen', name: 'Copenhagen', countryCode: 'DK', latitude: 55.6761, longitude: 12.5683, radiusMeters: 20_000 },
  { slug: 'stockholm', name: 'Stockholm', countryCode: 'SE', latitude: 59.3293, longitude: 18.0686, radiusMeters: 20_000 },
  { slug: 'new-york', name: 'New York', countryCode: 'US', latitude: 40.7128, longitude: -74.006, radiusMeters: 25_000 },
  { slug: 'san-francisco', name: 'San Francisco', countryCode: 'US', latitude: 37.7749, longitude: -122.4194, radiusMeters: 25_000 },
  { slug: 'chicago', name: 'Chicago', countryCode: 'US', latitude: 41.8781, longitude: -87.6298, radiusMeters: 25_000 },
  { slug: 'austin', name: 'Austin', countryCode: 'US', latitude: 30.2672, longitude: -97.7431, radiusMeters: 25_000 },
  { slug: 'toronto', name: 'Toronto', countryCode: 'CA', latitude: 43.6532, longitude: -79.3832, radiusMeters: 25_000 },
  { slug: 'sydney', name: 'Sydney', countryCode: 'AU', latitude: -33.8688, longitude: 151.2093, radiusMeters: 25_000 },
  { slug: 'tokyo', name: 'Tokyo', countryCode: 'JP', latitude: 35.6762, longitude: 139.6503, radiusMeters: 25_000 },
  { slug: 'seoul', name: 'Seoul', countryCode: 'KR', latitude: 37.5665, longitude: 126.978, radiusMeters: 25_000 },
  { slug: 'singapore', name: 'Singapore', countryCode: 'SG', latitude: 1.3521, longitude: 103.8198, radiusMeters: 20_000 },
  { slug: 'mexico-city', name: 'Mexico City', countryCode: 'MX', latitude: 19.4326, longitude: -99.1332, radiusMeters: 25_000 },
]

export const DEFAULT_REGION: Region = REGIONS[0] as Region

/** The symbol a region or ISO currency code prints in front of a price. */
export function currencySymbol(regionOrCode: Pick<Region, 'currency'> | string): string {
  const code = (typeof regionOrCode === 'string' ? regionOrCode : regionOrCode.currency).toLowerCase()
  return CURRENCY_SYMBOLS[code] ?? '$'
}

/** Construct a complete Region for any city and country on Earth. */
export function buildCustomRegion(input: {
  name: string
  latitude: number
  longitude: number
  countryCode?: string | null
  countryName?: string | null
  radiusMeters?: number
  slug?: string
  currency?: string
  market?: string
}): Region {
  const cleanName = String(input.name ?? '').trim().slice(0, 80) || 'Nearby'
  const lat = Number(input.latitude)
  const lng = Number(input.longitude)
  const nearest = nearestFeaturedRegion(lat, lng)
  const explicitCountry = input.countryCode ? String(input.countryCode).trim().toUpperCase() : ''
  const withinHub = nearest
    && nearest.distanceMeters <= Math.min(nearest.region.radiusMeters, 30_000)
    && (!explicitCountry || explicitCountry === nearest.region.countryCode)

  const inferredCountry = explicitCountry || (withinHub ? nearest.region.countryCode : inferCountryCodeFromCoords(lat, lng))
  const defaults = countryDefaultsFor(inferredCountry)
  const radiusMeters = Math.max(3_000, Math.min(200_000, Math.round(Number(input.radiusMeters) || 20_000)))
  const slug = input.slug ? slugifyCityName(input.slug) : slugifyCityName(cleanName)

  return {
    slug,
    name: cleanName,
    market: input.market || (withinHub ? nearest.region.market : slug),
    currency: (input.currency || defaults.currency).toLowerCase(),
    locale: defaults.locale,
    countryCode: defaults.countryCode,
    countryName: String(input.countryName || defaults.countryName).trim().slice(0, 80),
    timezone: defaults.timezone,
    latitude: Number(lat.toFixed(6)),
    longitude: Number(lng.toFixed(6)),
    radiusMeters,
    box: boxAround(lat, lng, radiusMeters),
    cityFallback: cleanName,
    addressStyle: defaults.addressStyle,
    isCustom: true,
  }
}

export function nearestFeaturedRegion(latitude: number, longitude: number): { region: Region, distanceMeters: number } | null {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude))
    return null
  let best: { region: Region, distanceMeters: number } | null = null
  for (const region of REGIONS) {
    const distanceMeters = distanceInMeters(
      { latitude, longitude },
      { latitude: region.latitude, longitude: region.longitude },
    )
    if (!best || distanceMeters < best.distanceMeters)
      best = { region, distanceMeters }
  }
  return best
}

function isValidCoords(lat: number, lng: number): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
    && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
}

export function inferCountryCodeFromCoords(lat: number, lng: number): string {
  // Check exact nearby global/featured city presets first so border hubs (e.g. NRW Germany) are never misclassified.
  const allCities = [...REGIONS, ...GLOBAL_CITY_PRESETS]
  let closestPreset: { countryCode: string, dist: number } | null = null
  for (const city of allCities) {
    const dist = distanceInMeters({ latitude: lat, longitude: lng }, { latitude: city.latitude, longitude: city.longitude })
    if (dist <= 35_000 && (!closestPreset || dist < closestPreset.dist))
      closestPreset = { countryCode: city.countryCode, dist }
  }
  if (closestPreset)
    return closestPreset.countryCode

  // Piecewise Netherlands eastern border so NRW Germany (Cologne, Dusseldorf, Wuppertal, Gescher) stays DE.
  if (lat >= 50.75 && lat <= 53.6 && lng >= 3.3 && lng <= 7.22) {
    const maxNlLng = lat < 51.45 ? 6.18 : lat < 51.85 ? 6.12 : lat < 52.35 ? 6.75 : 7.15
    if (lng <= maxNlLng)
      return 'NL'
  }
  if (lat >= 49.5 && lat <= 51.5 && lng >= 2.5 && lng <= 6.4)
    return 'BE'
  if (lat >= 45.8 && lat <= 47.8 && lng >= 5.9 && lng <= 10.5)
    return 'CH'
  if (lat >= 46.3 && lat <= 49.0 && lng >= 9.5 && lng <= 17.2)
    return 'AT'
  if (lat >= 47.2 && lat <= 55.1 && lng >= 5.8 && lng <= 15.1)
    return 'DE'
  if (lat >= 49.8 && lat <= 60.9 && lng >= -8.6 && lng <= 1.8)
    return 'GB'
  if (lat >= 24.4 && lat <= 49.5 && lng >= -125 && lng <= -66.9)
    return 'US'
  return 'US'
}

/** The region with this slug (featured hub or global city preset), or nothing. */
export function regionBySlug(slug: string | undefined | null): Region | undefined {
  if (!slug)
    return undefined

  const normalized = String(slug).trim().toLowerCase()
  const featured = REGIONS.find(region => region.slug === normalized)
  if (featured)
    return featured

  const preset = GLOBAL_CITY_PRESETS.find(city => city.slug === normalized)
  if (preset) {
    return buildCustomRegion({
      slug: preset.slug,
      name: preset.name,
      countryCode: preset.countryCode,
      latitude: preset.latitude,
      longitude: preset.longitude,
      radiusMeters: preset.radiusMeters ?? 20_000,
      market: preset.market,
    })
  }

  return undefined
}

export function parseLocationCookie(raw: string | null | undefined): SavedVisitorLocation | null {
  if (!raw || typeof raw !== 'string')
    return null
  try {
    const decoded = raw.startsWith('{') ? raw : decodeURIComponent(raw)
    const parsed = JSON.parse(decoded) as Record<string, unknown>
    const latitude = Number(parsed?.latitude)
    const longitude = Number(parsed?.longitude)
    const name = String(parsed?.name ?? '').trim().slice(0, 80)
    if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude))
      return null
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180)
      return null
    return {
      slug: typeof parsed.slug === 'string' && parsed.slug.trim() ? slugifyCityName(parsed.slug) : undefined,
      name,
      countryCode: String(parsed.countryCode ?? '').trim().toUpperCase().slice(0, 2) || inferCountryCodeFromCoords(latitude, longitude),
      countryName: typeof parsed.countryName === 'string' ? parsed.countryName.trim().slice(0, 80) : undefined,
      latitude,
      longitude,
      radiusMeters: Number.isFinite(Number(parsed.radiusMeters)) ? Number(parsed.radiusMeters) : undefined,
      currency: typeof parsed.currency === 'string' ? parsed.currency.trim().toLowerCase().slice(0, 4) : undefined,
    }
  }
  catch {
    return null
  }
}

export function serializeLocationCookie(location: SavedVisitorLocation): string {
  return encodeURIComponent(JSON.stringify({
    slug: location.slug ? slugifyCityName(location.slug) : slugifyCityName(location.name),
    name: location.name.trim().slice(0, 80),
    countryCode: (location.countryCode || 'US').toUpperCase().slice(0, 2),
    countryName: location.countryName?.trim().slice(0, 80),
    latitude: Number(Number(location.latitude).toFixed(5)),
    longitude: Number(Number(location.longitude).toFixed(5)),
    radiusMeters: location.radiusMeters ? Math.round(location.radiusMeters) : undefined,
    currency: location.currency?.toLowerCase().slice(0, 4),
  }))
}

export interface HeaderMapLike {
  get?: (name: string) => string | null
  [key: string]: unknown
}

function readHeader(headers: HeaderMapLike | undefined, name: string): string {
  if (!headers)
    return ''
  if (typeof headers.get === 'function')
    return String(headers.get(name) ?? '').trim()
  const direct = headers[name] ?? headers[name.toLowerCase()]
  return typeof direct === 'string' ? direct.trim() : ''
}

/**
 * Extract visitor city/country/coordinates from standard edge/CDN headers
 * (Cloudflare, Vercel, AWS CloudFront, Fastly, or reverse proxy).
 */
export function detectLocationFromHeaders(headers?: HeaderMapLike): Region | null {
  if (!headers)
    return null

  const latRaw = readHeader(headers, 'cf-iplatitude')
    || readHeader(headers, 'x-vercel-ip-latitude')
    || readHeader(headers, 'cloudfront-viewer-latitude')
    || readHeader(headers, 'x-geo-latitude')
  const lngRaw = readHeader(headers, 'cf-iplongitude')
    || readHeader(headers, 'x-vercel-ip-longitude')
    || readHeader(headers, 'cloudfront-viewer-longitude')
    || readHeader(headers, 'x-geo-longitude')
  const cityRaw = readHeader(headers, 'cf-ipcity')
    || readHeader(headers, 'x-vercel-ip-city')
    || readHeader(headers, 'cloudfront-viewer-city')
    || readHeader(headers, 'x-geo-city')
  const countryRaw = readHeader(headers, 'cf-ipcountry')
    || readHeader(headers, 'x-vercel-ip-country')
    || readHeader(headers, 'cloudfront-viewer-country')
    || readHeader(headers, 'x-geo-country')

  const lat = Number(latRaw)
  const lng = Number(lngRaw)
  const countryCode = countryRaw && countryRaw.length === 2 && countryRaw !== 'XX' && countryRaw !== 'T1'
    ? countryRaw.toUpperCase()
    : ''

  let decodedCity = cityRaw
  try {
    if (decodedCity.includes('%'))
      decodedCity = decodeURIComponent(decodedCity)
  }
  catch {}

  if (latRaw && lngRaw && isValidCoords(lat, lng) && (lat !== 0 || lng !== 0)) {
    const nearest = nearestFeaturedRegion(lat, lng)
    if (nearest && nearest.distanceMeters <= 12_000 && (!decodedCity || slugifyCityName(decodedCity) === nearest.region.slug))
      return nearest.region

    return buildCustomRegion({
      name: decodedCity || nearest?.region.name || countryDefaultsFor(countryCode).countryName,
      countryCode: countryCode || undefined,
      latitude: lat,
      longitude: lng,
      radiusMeters: 20_000,
    })
  }

  if (decodedCity) {
    const preset = regionBySlug(slugifyCityName(decodedCity))
    if (preset)
      return preset
  }

  if (countryCode) {
    const featuredForCountry = REGIONS.find(r => r.countryCode === countryCode)
    if (featuredForCountry)
      return featuredForCountry
    const presetForCountry = GLOBAL_CITY_PRESETS.find(c => c.countryCode === countryCode)
    if (presetForCountry)
      return regionBySlug(presetForCountry.slug) ?? null
  }

  return null
}

/**
 * Resolve the active visitor region from explicit URL coordinates/region,
 * saved location cookie, CDN geo headers, or locale fallback.
 */
export function resolveVisitorRegion(options: {
  query?: Record<string, string | undefined>
  locale?: string | null
  cookie?: string | null
  headers?: HeaderMapLike
} = {}): Region {
  const q = options.query ?? {}

  // 1. Explicit lat/lng query parameters work for ANY city and country worldwide.
  const lat = Number(q.lat)
  const lng = Number(q.lng)
  if (q.lat !== undefined && q.lng !== undefined && q.lat !== '' && q.lng !== '' && isValidCoords(lat, lng)) {
    const featuredMatch = q.region ? REGIONS.find(r => r.slug === String(q.region).toLowerCase()) : undefined
    if (featuredMatch && !q.city)
      return featuredMatch
    return buildCustomRegion({
      name: q.city || q.region || 'Nearby',
      countryCode: q.country || undefined,
      latitude: lat,
      longitude: lng,
      radiusMeters: Number(q.radius) || 20_000,
      slug: q.region || undefined,
    })
  }

  // 2. Explicit ?region=<slug> (matches featured hubs OR global city presets).
  const explicit = regionBySlug(q.region)
  if (explicit)
    return explicit

  // 3. Saved visitor location cookie (set via GPS "Near me" or global city switcher).
  const saved = parseLocationCookie(options.cookie)
  if (saved) {
    const featured = saved.slug ? REGIONS.find(r => r.slug === saved.slug) : undefined
    if (featured && slugifyCityName(saved.name) === featured.slug)
      return featured
    return buildCustomRegion({
      slug: saved.slug,
      name: saved.name,
      countryCode: saved.countryCode,
      countryName: saved.countryName,
      latitude: saved.latitude,
      longitude: saved.longitude,
      radiusMeters: saved.radiusMeters ?? 20_000,
      currency: saved.currency,
    })
  }

  // 4. Edge / CDN geolocation headers.
  const fromHeaders = detectLocationFromHeaders(options.headers)
  if (fromHeaders)
    return fromHeaders

  // 5. Language fallback (keeps German visitors in NRW, Dutch in Amsterdam, English/default in LA).
  if (options.locale) {
    const byLocale = REGIONS.find(region => region.locale === options.locale)
    if (byLocale)
      return byLocale
    if (options.locale === 'nl') {
      const amsterdam = regionBySlug('amsterdam')
      if (amsterdam)
        return amsterdam
    }
  }

  return DEFAULT_REGION
}

/**
 * Backward-compatible region resolver used by views, scripts, and tests.
 * Accepts either a region slug or a full request query + optional cookie.
 */
export function resolveRegion(
  asked?: string | Record<string, string | undefined> | null,
  locale?: string | null,
  cookie?: string | null,
): Region {
  if (asked && typeof asked === 'object') {
    return resolveVisitorRegion({ query: asked, locale, cookie })
  }
  return resolveVisitorRegion({
    query: asked ? { region: asked } : {},
    locale,
    cookie,
  })
}

/** Query string fragment to preserve any region or custom city coordinates in links. */
export function regionQueryParams(region: Region): string {
  if (!region.isCustom || REGIONS.some(r => r.slug === region.slug))
    return `region=${encodeURIComponent(region.slug)}`
  const params = new URLSearchParams({
    lat: String(region.latitude),
    lng: String(region.longitude),
    city: region.name,
    country: region.countryCode,
  })
  return params.toString()
}
