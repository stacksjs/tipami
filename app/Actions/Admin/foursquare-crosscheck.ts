import { createHash } from 'node:crypto'
import { parse as parseCsv } from 'csv-parse/sync'
import { db } from '@stacksjs/database'
import type { DatabaseSchema } from '@stacksjs/database'
import { distanceInMeters } from '../Business/geo'
import { regionBySlug } from '../Business/regions'

export type FoursquareDirectoryType = 'restaurant' | 'cafe' | 'bakery' | 'grocery' | 'farm'
export type FoursquareFormat = 'auto' | 'json' | 'ndjson' | 'csv'

export interface FoursquarePlace {
  fsqPlaceId: string
  name: string
  type: FoursquareDirectoryType
  categories: string[]
  address: string
  city: string
  postalCode: string
  latitude: number
  longitude: number
  dateClosed: string | null
  website: string
  tel: string
}

export interface FoursquareExtract {
  region: string
  releaseDate: string | null
  totalRows: number
  ignoredNonFood: number
  ignoredOutOfBounds: number
  places: FoursquarePlace[]
}

export interface FoursquareDrift {
  addressChanged: boolean
  postalCodeChanged: boolean
  distanceMeters: number
}

export interface FoursquareCrossCheckMatch {
  fsqPlaceId: string
  fsqName: string
  fsqType: FoursquareDirectoryType
  fsqAddress: string
  fsqCity: string
  fsqPostalCode: string
  fsqDateClosed: string | null
  businessId: number
  businessSlug: string
  businessName: string
  businessAddress: string
  source: string
  sourceId: string | null
  drift: FoursquareDrift
}

export interface FoursquareAmbiguousMatch {
  fsqPlaceId: string
  fsqName: string
  fsqType: FoursquareDirectoryType
  fsqDateClosed: string | null
  candidates: Array<{ businessId: number, slug: string, name: string, distanceMeters: number }>
}

export interface FoursquareCrossCheckReport {
  region: string
  market: string
  releaseDate: string | null
  revision: string
  summary: {
    totalRows: number
    inScopeFoodPlaces: number
    ignoredNonFood: number
    ignoredOutOfBounds: number
    confirmed: number
    withLocationDrift: number
    closedCandidates: number
    protected: number
    ambiguous: number
    missingFromDirectory: number
  }
  confirmed: FoursquareCrossCheckMatch[]
  closedCandidates: FoursquareCrossCheckMatch[]
  protected: Array<FoursquareCrossCheckMatch & { reason: string }>
  ambiguous: FoursquareAmbiguousMatch[]
  missingFromDirectory: FoursquarePlace[]
}

const MATCH_RADIUS_METERS = 100
const DRIFT_THRESHOLD_METERS = 25
const MAX_EXTRACT_ROWS = 25_000

const directoryFields = [
  'id', 'slug', 'name', 'address', 'city', 'postal_code', 'latitude', 'longitude', 'type',
  'market_id', 'source', 'source_id', 'source_name', 'is_partner', 'is_claimed', 'team_id', 'deleted_at',
] as const
type DirectoryRow = Pick<DatabaseSchema['businesses'], typeof directoryFields[number]>

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string')
    return ''
  return value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function normalizeName(name: string): string {
  return name.normalize('NFKD').toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, '')
}

function normalizeAddress(value: string): string {
  return value.normalize('NFKD').toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, '')
}

function parseCategoryLabels(raw: unknown): string[] {
  if (Array.isArray(raw))
    return raw.map(item => cleanText(item, 160)).filter(Boolean)
  if (typeof raw !== 'string')
    return []
  const trimmed = raw.trim()
  if (!trimmed)
    return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed))
        return parsed.map(item => cleanText(item, 160)).filter(Boolean)
    }
    catch {}
  }
  return trimmed.split(/[|;,]/).map(item => cleanText(item, 160)).filter(Boolean)
}

/** Map Foursquare OS Places category labels to Tipami's directory categories, or null if non-food. */
export function mapFoursquareCategory(labels: string[]): FoursquareDirectoryType | null {
  const joined = labels.join(' | ').toLowerCase()
  if (!joined)
    return null

  // Order matters: more specific food categories win over broad "Dining and Drinking".
  if (/\b(farm|farmers market|farm stand|orchard|winery|vineyard|creamery)\b/.test(joined))
    return 'farm'
  if (/\b(bakery|patisserie|pastry|bagel|donut|doughnut|cupcake|dessert shop)\b/.test(joined))
    return 'bakery'
  if (/\b(coffee|cafe|café|tea house|tea room|espresso|roaster|juice bar|smoothie|ice cream|gelato)\b/.test(joined))
    return 'cafe'
  if (/\b(grocery|supermarket|organic grocery|health food store|butcher|fish market|deli|bodega|specialty food|cheese shop|greengrocer|food market)\b/.test(joined))
    return 'grocery'
  if (/\b(dining and drinking|restaurant|bistro|diner|pizzeria|taqueria|trattoria|ramen|sushi|noodle|taco|burger|bbq|barbecue|steakhouse|seafood|brewery|pub|gastropub|food truck|food court|eatery|fast food|sandwich|salad|brunch|breakfast)\b/.test(joined))
    return 'restaurant'

  return null
}

function detectFormat(text: string, format: FoursquareFormat): 'json' | 'ndjson' | 'csv' {
  if (format !== 'auto')
    return format
  const first = text.trimStart()[0] ?? ''
  if (first === '[')
    return 'json'
  if (first === '{') {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { places?: unknown }).places))
        return 'json'
    }
    catch {}
    return 'ndjson'
  }
  return 'csv'
}

function parseRawRecords(text: string, format: FoursquareFormat): { releaseDate: string | null, records: Array<Record<string, unknown>> } {
  const detected = detectFormat(text, format)
  if (detected === 'json') {
    const parsed = JSON.parse(text) as unknown
    if (Array.isArray(parsed))
      return { releaseDate: null, records: parsed.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object')) }
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { places?: unknown }).places)) {
      const obj = parsed as { releaseDate?: unknown, release_date?: unknown, places: unknown[] }
      const release = cleanText(obj.releaseDate ?? obj.release_date, 40) || null
      return { releaseDate: release, records: obj.places.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object')) }
    }
    throw new Error('JSON Foursquare extract must be an array or an object with a "places" array.')
  }

  if (detected === 'ndjson') {
    const records: Array<Record<string, unknown>> = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed)
        continue
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        records.push(parsed as Record<string, unknown>)
    }
    return { releaseDate: null, records }
  }

  const records = parseCsv(text, { columns: true, skip_empty_lines: true, relax_column_count: true }) as Array<Record<string, unknown>>
  return { releaseDate: null, records }
}

function parseDateClosed(value: unknown): string | null {
  const text = cleanText(value, 40)
  if (!text || text.toLowerCase() === 'null' || text.toLowerCase() === 'none')
    return null
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : text
}

/**
 * Parse and filter a local authorized Foursquare OS Places extract (JSON, NDJSON, or CSV)
 * to food, coffee, bakery, grocery, and farm places inside one Tipami region.
 */
export function readFoursquareExtract(
  rawText: string,
  regionSlug: string,
  format: FoursquareFormat = 'auto',
): FoursquareExtract {
  const region = regionBySlug(regionSlug)
  if (!region)
    throw new Error(`Unknown region "${regionSlug}".`)

  const { releaseDate, records } = parseRawRecords(rawText, format)
  if (records.length === 0)
    throw new Error('The Foursquare extract contains no rows.')
  if (records.length > MAX_EXTRACT_ROWS)
    throw new Error(`The Foursquare extract exceeds the ${MAX_EXTRACT_ROWS}-row review limit.`)

  const { south, west, north, east } = region.box
  const seen = new Set<string>()
  const places: FoursquarePlace[] = []
  let ignoredNonFood = 0
  let ignoredOutOfBounds = 0

  for (const row of records) {
    const fsqPlaceId = cleanText(row.fsq_place_id ?? row.fsqPlaceId ?? row.id, 120)
    const name = cleanText(row.name, 160)
    const latitude = Number(row.latitude ?? row.lat)
    const longitude = Number(row.longitude ?? row.lng ?? row.lon)
    if (!fsqPlaceId || !name || !Number.isFinite(latitude) || !Number.isFinite(longitude))
      continue

    if (latitude < south || latitude > north || longitude < west || longitude > east) {
      ignoredOutOfBounds += 1
      continue
    }

    const categories = parseCategoryLabels(row.fsq_category_labels ?? row.categories ?? row.category)
    const type = mapFoursquareCategory(categories)
    if (!type) {
      ignoredNonFood += 1
      continue
    }

    if (seen.has(fsqPlaceId))
      continue
    seen.add(fsqPlaceId)

    places.push({
      fsqPlaceId,
      name,
      type,
      categories,
      address: cleanText(row.address, 500),
      city: cleanText(row.locality ?? row.city, 120) || region.name,
      postalCode: cleanText(row.postcode ?? row.postalCode ?? row.postal_code, 30),
      latitude,
      longitude,
      dateClosed: parseDateClosed(row.date_closed ?? row.dateClosed),
      website: cleanText(row.website, 300),
      tel: cleanText(row.tel ?? row.phone, 60),
    })
  }

  places.sort((a, b) => a.fsqPlaceId.localeCompare(b.fsqPlaceId))
  return {
    region: region.slug,
    releaseDate,
    totalRows: records.length,
    ignoredNonFood,
    ignoredOutOfBounds,
    places,
  }
}

function protectionReason(row: DirectoryRow, locked: Set<number>): string | null {
  if (row.deleted_at)
    return 'hidden listing'
  if (row.is_partner)
    return 'partner merchant'
  if (row.is_claimed || row.team_id != null)
    return 'claimed listing'
  if (row.type === 'home_kitchen')
    return 'home kitchen'
  if (locked.has(row.id))
    return 'pending claim or merge'
  return null
}

function buildMatch(place: FoursquarePlace, row: DirectoryRow): FoursquareCrossCheckMatch {
  const distanceMeters = Math.round(distanceInMeters(
    { latitude: Number(row.latitude), longitude: Number(row.longitude) },
    { latitude: place.latitude, longitude: place.longitude },
  ))
  const addressChanged = Boolean(place.address) && Boolean(row.address)
    && normalizeAddress(place.address) !== normalizeAddress(String(row.address))
  const postalCodeChanged = Boolean(place.postalCode) && Boolean(row.postal_code)
    && normalizeAddress(place.postalCode) !== normalizeAddress(String(row.postal_code))

  return {
    fsqPlaceId: place.fsqPlaceId,
    fsqName: place.name,
    fsqType: place.type,
    fsqAddress: place.address,
    fsqCity: place.city,
    fsqPostalCode: place.postalCode,
    fsqDateClosed: place.dateClosed,
    businessId: Number(row.id),
    businessSlug: String(row.slug),
    businessName: String(row.name),
    businessAddress: String(row.address ?? ''),
    source: String(row.source ?? ''),
    sourceId: row.source_id ? String(row.source_id) : null,
    drift: {
      addressChanged,
      postalCodeChanged,
      distanceMeters,
    },
  }
}

/**
 * Read-only cross-check of an authorized Foursquare OS Places extract against Tipami's
 * directory listings in the region's market. Never mutates the database.
 */
export async function crossCheckFoursquareDirectory(extract: FoursquareExtract): Promise<FoursquareCrossCheckReport> {
  const region = regionBySlug(extract.region)
  if (!region)
    throw new Error(`Unknown region "${extract.region}".`)

  const market = await db.selectFrom('markets').select(['id', 'slug']).where('slug', '=', region.market).executeTakeFirst()
  if (!market)
    throw new Error(`Market "${region.market}" does not exist in this database.`)

  const rows = await db.selectFrom('businesses')
    .where('market_id', '=', market.id)
    .select([...directoryFields])
    .execute() as DirectoryRow[]
  const pendingClaims = await db.selectFrom('claims').select('business_id').where('status', '=', 'pending').execute()
  const merges = await db.selectFrom('listing_merges').select(['source_business_id', 'target_business_id']).execute()
  const locked = new Set<number>([
    ...pendingClaims.map(row => Number(row.business_id)),
    ...merges.flatMap(row => [Number(row.source_business_id), Number(row.target_business_id)]),
  ])

  const confirmed: FoursquareCrossCheckMatch[] = []
  const closedCandidates: FoursquareCrossCheckMatch[] = []
  const protectedMatches: Array<FoursquareCrossCheckMatch & { reason: string }> = []
  const ambiguous: FoursquareAmbiguousMatch[] = []
  const missingFromDirectory: FoursquarePlace[] = []

  for (const place of extract.places) {
    const targetName = normalizeName(place.name)
    const nearby = rows
      .filter((row) => {
        if (row.latitude == null || row.longitude == null)
          return false
        const dist = distanceInMeters(
          { latitude: Number(row.latitude), longitude: Number(row.longitude) },
          { latitude: place.latitude, longitude: place.longitude },
        )
        if (dist > MATCH_RADIUS_METERS)
          return false
        const rowName = normalizeName(String(row.name ?? ''))
        const sourceName = normalizeName(String(row.source_name ?? ''))
        return (targetName.length > 0 && (rowName === targetName || sourceName === targetName))
      })
      .map(row => ({
        row,
        distanceMeters: Math.round(distanceInMeters(
          { latitude: Number(row.latitude), longitude: Number(row.longitude) },
          { latitude: place.latitude, longitude: place.longitude },
        )),
      }))
      .sort((a, b) => a.distanceMeters - b.distanceMeters || Number(a.row.id) - Number(b.row.id))

    if (nearby.length === 0) {
      if (!place.dateClosed)
        missingFromDirectory.push(place)
      continue
    }

    if (nearby.length > 1) {
      ambiguous.push({
        fsqPlaceId: place.fsqPlaceId,
        fsqName: place.name,
        fsqType: place.type,
        fsqDateClosed: place.dateClosed,
        candidates: nearby.map(({ row, distanceMeters }) => ({
          businessId: Number(row.id),
          slug: String(row.slug),
          name: String(row.name),
          distanceMeters,
        })),
      })
      continue
    }

    const matchedRow = nearby[0]!.row
    const match = buildMatch(place, matchedRow)
    const reason = protectionReason(matchedRow, locked)
    if (reason) {
      protectedMatches.push({ ...match, reason })
    }
    else if (place.dateClosed) {
      closedCandidates.push(match)
    }
    else {
      confirmed.push(match)
    }
  }

  const withLocationDrift = confirmed.filter(
    match => match.drift.addressChanged || match.drift.postalCodeChanged || match.drift.distanceMeters > DRIFT_THRESHOLD_METERS,
  ).length

  const revision = createHash('sha256')
    .update(JSON.stringify({
      region: extract.region,
      market: market.slug,
      releaseDate: extract.releaseDate,
      confirmed: confirmed.map(m => [m.fsqPlaceId, m.businessId, m.drift]),
      closedCandidates: closedCandidates.map(m => [m.fsqPlaceId, m.businessId, m.fsqDateClosed]),
      missing: missingFromDirectory.map(p => p.fsqPlaceId),
    }))
    .digest('hex')
    .slice(0, 16)

  return {
    region: extract.region,
    market: String(market.slug),
    releaseDate: extract.releaseDate,
    revision,
    summary: {
      totalRows: extract.totalRows,
      inScopeFoodPlaces: extract.places.length,
      ignoredNonFood: extract.ignoredNonFood,
      ignoredOutOfBounds: extract.ignoredOutOfBounds,
      confirmed: confirmed.length,
      withLocationDrift,
      closedCandidates: closedCandidates.length,
      protected: protectedMatches.length,
      ambiguous: ambiguous.length,
      missingFromDirectory: missingFromDirectory.length,
    },
    confirmed,
    closedCandidates,
    protected: protectedMatches,
    ambiguous,
    missingFromDirectory,
  }
}
