import type { OpeningInterval, OpenState } from './hours'
import type { BusinessVisual } from './identity'
import { isKitchenPaused } from '@stacksjs/commerce/kitchen-status'
import { scoreDiscoveryCandidate } from '@stacksjs/commerce/ranking'
import { db } from '@stacksjs/database'
import type { DiscoveryBounds, DiscoveryService } from '../../Shared/discovery-filters'
import { discoverySearchWords, foldSearchText, matchesDiscoveryWords, matchesTaste } from '../../Shared/discovery-search'
import type { BusinessFeatureSettings } from '../Config/marketplace'
import { evaluateConfigurableLocalsSeal, getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { diningProfileFor } from '../Dine/reservations'
import { listBusinessPhotos } from '../Media/photos'
import type { BusinessStory } from '../Merchant/story'
import { storyFromRow } from '../Merchant/story'
import { deliveryFee } from '../Order/pricing'
import { menuProducts } from '../Order/menu'
import { menuAvailability } from '../Order/menu-availability'
import { loadHours, marketTimezone } from './business-hours'
import { boundingBox, distanceInMeters } from './geo'
import { localTime, openStatus } from './hours'
import { visualFor } from './identity'
import { dishPhotoFor } from './imagery'
import { publicAddress, publicCoordinates } from './privacy'
import { availableSurplusBusinessIds } from './surplus'

/**
 * Business discovery: the query behind the browse page, the map and the API.
 *
 * Geography is done here rather than by the search engine, whose drivers have
 * no radius filter of any kind. That is not a workaround so much as a division
 * of labour - the index is good at text relevance and knows nothing about the
 * ground, so it gets the text and this gets the distance.
 *
 * The shape is a bounding box in SQL, then an exact circle in code. The box is
 * indexable and cheap and keeps too much; the haversine is exact and would be
 * wasteful across a whole city. Together they read a neighbourhood.
 */

export interface BusinessSearchQuery {
  latitude?: number
  longitude?: number
  /** Metres. Ignored without a centre to measure from. */
  radiusMeters?: number
  /** Free text over name, cuisine, description, city, and menu dishes. */
  q?: string
  type?: string
  openNow?: boolean | 'confirmed'
  /** Only businesses that can actually take an order. */
  partnersOnly?: boolean
  /** Only partners that can take an order for this service through Tipami. */
  fulfilment?: 'delivery' | 'pickup' | 'dinein'
  /**
   * Only places offering this service, partner or not, leaving out a partner
   * whose kitchen or market has paused orders: the web Discover tabs.
   */
  service?: DiscoveryService
  /** Any of these cuisines, matched inside the free-text cuisine (`mexican` finds "Mexican, Tacos"). */
  cuisines?: string[]
  /**
   * A map view. When given it replaces the radius: the places inside the
   * view, wherever it has been panned to, still measured from the centre.
   */
  bounds?: DiscoveryBounds | null
  /** Only these places; an empty list matches none. */
  onlySlugs?: string[]
  /** Only places matching any of these favourite cuisines or dietary tags (see matchesTaste). */
  tasteTerms?: string[]
  /** Filter to places offering dishes matching all requested dietary tags (e.g. vegan, gluten-free). */
  dietary?: string[]
  /** Filter to places offering dishes free of all listed allergens (e.g. peanuts, dairy). */
  excludeAllergens?: string[]
  /** Maximum price tier (1..4). */
  maxPriceTier?: number
  /** Minimum average rating (1..5). */
  minRating?: number
  /** Maximum estimated delivery/pickup ETA in minutes, for places taking orders. */
  maxEtaMinutes?: number
  /** Maximum estimated delivery fee in cents (0 = free / waived delivery), for places delivering now. */
  maxDeliveryFeeCents?: number
  /** Only show places with an active coupon/promo. */
  hasPromo?: boolean
  /** Only show places with an active promo or an in-stock rescue bag. */
  offersOnly?: boolean
  /** Only show places that earned the "Recommended by locals" trust seal. */
  localsOnly?: boolean
  /** Only show places currently offering active Rescue Bags. */
  rescueOnly?: boolean
  sort?: 'distance' | 'rating' | 'name' | 'recommended' | 'eta' | 'delivery_fee'
  limit?: number
  offset?: number
}

export interface MatchingDishSnippet {
  id: number
  name: string
  priceCents: number
}

interface BusinessSearchMatch {
  id: number
  name: string
  slug: string
  type: string
  cuisine: string
  description: string
  address: string
  city: string
  latitude: number
  longitude: number
  priceTier: number
  currency: string
  ratingAverage: number
  ratingCount: number
  localFiveStarCount: number
  localsRecommended: boolean
  activeSurplusCount: number
  isPartner: boolean
  isClaimed: boolean
  ordersPaused: boolean
  offersDelivery: boolean
  offersPickup: boolean
  offersDineIn: boolean
  prepTimeMinutes: number
  estimatedEtaMinutes: number
  deliveryFeeCents: number
  hasActivePromo: boolean
  dietaryTags: string[]
  inStorePriceGuarantee: boolean
  acceptsWaitlist: boolean
  matchingDishes: MatchingDishSnippet[]
  /** Metres from the requested centre, or null when none was given. */
  distanceMeters: number | null
  /** Whether the coordinates above are a rounded stand-in; see ./privacy. */
  approximateLocation: boolean
  openState: OpenState
  closesInMinutes?: number
  opensInMinutes?: number
}

export type BusinessResult = BusinessSearchMatch & BusinessVisual

const DEFAULT_RADIUS_METERS = 5000
/** The columns that decide whether a place is in a page and where it ranks. */
const DISCOVERY_COLUMNS = [
  'id', 'name', 'slug', 'type', 'cuisine', 'city', 'latitude', 'longitude', 'price_tier',
  'rating_average', 'rating_count', 'is_partner', 'is_claimed', 'offers_delivery', 'offers_pickup',
  'offers_dine_in', 'prep_time_minutes', 'busy_prep_bump_minutes', 'orders_paused_until', 'market_id',
  'accepts_waitlist',
]
const MAX_LIMIT = 400
/** A map draws every place in its view; pins are small, so it may ask for more of them than for cards. */
const MAX_PINS = 1000
const MAX_CUISINES = 20
const MAX_ONLY_SLUGS = 500
const FULFILMENT_COLUMNS = { delivery: 'offers_delivery', pickup: 'offers_pickup', dinein: 'offers_dine_in' } as const

export interface BusinessSearchPage {
  data: BusinessResult[]
  total: number
  nextOffset: number | null
  /**
   * With an open-now filter, how many more places every other filter would
   * have kept but whose hours say they are closed: the "show N more places
   * outside current hours" offer. 0 without one.
   */
  closedCount: number
}

/** A place as a map pin: where it is and what its popup says, without the card's text. */
export interface DiscoveryPin {
  slug: string
  name: string
  type: string
  cuisine: string
  priceTier: number
  rating: number
  ratingCount: number
  acceptsOrders: boolean
  lat: number
  lng: number
  photo: string
  photoBlur: string
  hue: number
  hueEnd: number
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw))
    return raw.map(v => String(v).trim().toLowerCase()).filter(Boolean)
  if (typeof raw !== 'string' || !raw.trim())
    return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed))
      return parsed.map(v => String(v).trim().toLowerCase()).filter(Boolean)
  }
  catch {
    return raw.split(',').map(v => v.trim().toLowerCase()).filter(Boolean)
  }
  return []
}

function isKitchenPausedNow(pausedUntil: unknown, nowMs: number): boolean {
  return isKitchenPaused(pausedUntil ? String(pausedUntil) : null, new Date(nowMs))
}

/**
 * "Recommended by locals" seal ("Von Einheimischen empfohlen").
 * Earned through repeated 5-star local reviews or consistently high ratings.
 */
export function isLocalsRecommended(fiveStarCount: number, ratingAverage: number, ratingCount: number): boolean {
  return evaluateConfigurableLocalsSeal(fiveStarCount, ratingAverage, ratingCount)
}

function recommendedScore(item: BusinessSearchMatch): number {
  const base = scoreDiscoveryCandidate({
    ratingAverage: item.ratingAverage,
    ratingCount: item.ratingCount,
    distanceMeters: item.distanceMeters,
    estimatedMinutes: item.estimatedEtaMinutes,
    openState: item.openState,
    isPartner: item.isPartner,
    ordersPaused: item.ordersPaused,
    hasActivePromo: item.hasActivePromo,
  }, { priorMean: 4.2, priorWeight: 8 })
  const dishMatchBoost = item.matchingDishes.length > 0 ? 6 : 0
  const localsBoost = item.localsRecommended ? 4 : 0
  return base + dishMatchBoost + localsBoost
}

export async function searchBusinesses(query: BusinessSearchQuery = {}): Promise<BusinessResult[]> {
  return (await searchBusinessPage(query)).data
}

function chunkIds(ids: number[], size = 450): number[][] {
  const chunks: number[][] = []
  for (let i = 0; i < ids.length; i += size)
    chunks.push(ids.slice(i, i + size))
  return chunks
}

export async function searchBusinessPage(query: BusinessSearchQuery = {}): Promise<BusinessSearchPage> {
  const { results, closedCount } = await rankedMatches(query)
  const limit = Math.max(1, Math.min(Math.trunc(query.limit ?? 60), MAX_LIMIT))
  const offset = Math.max(0, Math.trunc(query.offset ?? 0))

  const data = await pageCards(results.slice(offset, offset + limit))
  const next = offset + data.length
  return { data, total: results.length, nextOffset: data.length > 0 && next < results.length ? next : null, closedCount }
}

/** What a region has, counted over everything in it rather than over one page of cards. */
export interface RegionOverview {
  total: number
  openNow: number
  takingOrders: number
  /** Most common first. */
  types: Array<{ type: string, count: number }>
  /** The nearest places open now that somebody has rated. */
  open: BusinessResult[]
  partners: BusinessResult[]
  farms: BusinessResult[]
  homeKitchens: BusinessResult[]
}

/** The home page's counts and rows from one ranking, reading card details only for the places it shows. */
export async function regionOverview(query: BusinessSearchQuery): Promise<RegionOverview> {
  const { results } = await rankedMatches(query)
  const first = (limit: number, keep: (place: BusinessSearchMatch) => boolean) => results.filter(keep).slice(0, limit)
  const rows = {
    open: first(6, place => place.openState === 'open' && place.ratingCount > 0),
    partners: first(6, place => place.isPartner && !place.ordersPaused),
    farms: first(3, place => place.type === 'farm'),
    homeKitchens: first(6, place => place.type === 'home_kitchen'),
  }
  const cards = new Map((await pageCards([...new Set(Object.values(rows).flat())])).map(card => [card.id, card]))
  const shown = (places: BusinessSearchMatch[]) => places.map(place => cards.get(place.id)!)

  const types = new Map<string, number>()
  for (const place of results)
    types.set(place.type, (types.get(place.type) ?? 0) + 1)

  return {
    total: results.length,
    openNow: results.filter(place => place.openState === 'open').length,
    takingOrders: results.filter(place => place.isPartner && !place.ordersPaused).length,
    types: [...types].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    open: shown(rows.open),
    partners: shown(rows.partners),
    farms: shown(rows.farms),
    homeKitchens: shown(rows.homeKitchens),
  }
}

/**
 * The same search as map pins: up to `limit` of the matches in their order,
 * each with only what a pin and its popup draw, so a map can ask for every
 * place in its view without the cards' text.
 */
export async function searchBusinessPins(query: BusinessSearchQuery = {}): Promise<{ data: DiscoveryPin[], total: number }> {
  const { results } = await rankedMatches(query)
  const limit = Math.max(1, Math.min(Math.trunc(query.limit ?? MAX_PINS), MAX_PINS))
  const slice = results.slice(0, limit)
  const heroes = await heroPhotos(slice.map(place => place.id))

  return {
    total: results.length,
    data: slice.map((place) => {
      const visual = visualFor(place)
      return {
        slug: place.slug,
        name: place.name,
        type: place.type,
        cuisine: place.cuisine,
        priceTier: place.priceTier,
        rating: place.ratingAverage,
        ratingCount: place.ratingCount,
        acceptsOrders: place.isPartner && !place.ordersPaused,
        lat: place.latitude,
        lng: place.longitude,
        photo: heroes.get(place.id) ?? visual.photo,
        photoBlur: visual.photoBlur,
        hue: visual.hue,
        hueEnd: visual.hueEnd,
      }
    }),
  }
}

/** Every match for a query, filtered and in its order, and how many the open-now filter alone left out. */
async function rankedMatches(query: BusinessSearchQuery): Promise<{ results: BusinessSearchMatch[], closedCount: number }> {
  const marketplaceCfg = await getMarketplaceConfig()
  const now = new Date()
  const rawLat = query.latitude
  const rawLng = query.longitude
  const centre = typeof rawLat === 'number' && typeof rawLng === 'number'
    && Number.isFinite(rawLat) && Number.isFinite(rawLng)
    && rawLat >= -90 && rawLat <= 90 && rawLng >= -180 && rawLng <= 180
    ? { latitude: rawLat, longitude: rawLng }
    : null
  const radius = Math.max(500, Math.min(250_000, Number(query.radiusMeters ?? DEFAULT_RADIUS_METERS) || DEFAULT_RADIUS_METERS))
  const orderableOnly = query.partnersOnly || Boolean(query.fulfilment)
  const words = discoverySearchWords(query.q ?? '')

  if (query.onlySlugs && query.onlySlugs.length === 0)
    return { results: [], closedCount: 0 }

  const rows = await candidateRows(query, centre, radius, words, orderableOnly, now)
  const inRadius = withinRadius(rows, centre, query.bounds ? null : radius)

  const filters: ProductFilters = {
    words,
    wantedDietary: (query.dietary ?? []).map(d => d.trim().toLowerCase().replace(/[-_\s]+/g, '-')).filter(Boolean),
    excludedAllergens: (query.excludeAllergens ?? []).map(a => a.trim().toLowerCase()).filter(Boolean),
    tasteTerms: (query.tasteTerms ?? []).map(term => String(term).trim()).filter(Boolean),
    cuisines: (query.cuisines ?? []).map(value => value.trim().toLowerCase()).filter(Boolean).slice(0, MAX_CUISINES),
  }
  const signals = await candidateSignals(inRadius.map(({ row }) => Number(row.id)), filters, now, marketplaceCfg)
  const candidates = inRadius.filter(({ row }) => passesCandidateFilters(row, query, filters, signals, marketplaceCfg))

  const [hoursByBusiness, marketContexts] = await Promise.all([
    loadHours(candidates.map(({ row }) => Number(row.id))),
    markets(),
  ])

  // The open-now filter is applied last and counted, so the page can say
  // what the time alone is holding back.
  const anyTime = { ...query, openNow: false }
  const results: BusinessSearchMatch[] = []
  let closedCount = 0
  for (const candidate of candidates) {
    const match = searchMatch(candidate, anyTime, orderableOnly, signals, hoursByBusiness, marketContexts, marketplaceCfg, now)
    if (!match)
      continue
    if (closedNow(match.openState, query.openNow))
      closedCount += 1
    else
      results.push(match)
  }

  sortResults(results, query.sort ?? (centre ? 'distance' : 'rating'))
  return { results, closedCount }
}

/** Whether the open-now filter leaves a place out: `true` drops the closed, `confirmed` also the unknown. */
function closedNow(state: OpenState, openNow: BusinessSearchQuery['openNow']): boolean {
  if (openNow === 'confirmed')
    return state !== 'open'
  return Boolean(openNow) && state === 'closed'
}

type Row = Record<string, unknown>
type MarketplaceConfig = Awaited<ReturnType<typeof getMarketplaceConfig>>

interface ProductFilters {
  words: ReturnType<typeof discoverySearchWords>
  wantedDietary: string[]
  excludedAllergens: string[]
  tasteTerms: string[]
  cuisines: string[]
}

/** What the menus, coupons, reviews and rescue bags say about each candidate. */
interface CandidateSignals {
  matchingDishesByBiz: Map<number, MatchingDishSnippet[]>
  dietaryTagsByBiz: Map<number, Set<string>>
  dietaryQualifiedBizIds: Set<number>
  promoBizIds: Set<number>
  fiveStarCountByBiz: Map<number, number>
  surplusCountByBiz: Map<number, number>
}

/**
 * Read only what can decide whether a place is in the page and where.
 *
 * Every filter SQL can answer exactly is answered there, the bounding box
 * included (idx_businesses_deleted_lat_lng), so the rows that come back are
 * the box's candidates and no more. The exact circle, the opening hours,
 * the menu filters and every computed ranking (distance, ETA, fee,
 * recommendation, a locale-aware name order) stay in code, over that set.
 * The long text a card shows (description, address) is read for the page
 * only, after it is cut; the description earlier only when the words need it.
 */
async function candidateRows(
  query: BusinessSearchQuery,
  centre: { latitude: number, longitude: number } | null,
  radius: number,
  words: ProductFilters['words'],
  orderableOnly: boolean | undefined,
  now: Date,
): Promise<Row[]> {
  const nowIso = now.toISOString()
  const where: string[] = ['deleted_at IS NULL']
  const params: unknown[] = []

  if (query.bounds) {
    where.push('latitude >= ? AND latitude <= ? AND longitude >= ? AND longitude <= ?')
    params.push(query.bounds.south, query.bounds.north, query.bounds.west, query.bounds.east)
  }
  else if (centre) {
    const box = boundingBox(centre, radius)
    where.push('latitude >= ? AND latitude <= ? AND longitude >= ? AND longitude <= ?')
    params.push(box.minLatitude, box.maxLatitude, box.minLongitude, box.maxLongitude)
  }

  if (query.onlySlugs) {
    const slugs = query.onlySlugs.slice(0, MAX_ONLY_SLUGS)
    where.push(`slug IN (${slugs.map(() => '?').join(', ')})`)
    params.push(...slugs)
  }

  if (query.type) {
    where.push('type = ?')
    params.push(query.type)
  }


  if (orderableOnly) {
    where.push('is_partner = 1')
    // A paused kitchen or market cannot take the order this filter promises.
    where.push('COALESCE(julianday(orders_paused_until) > julianday(?), 0) = 0')
    params.push(nowIso)
    const pausedMarkets = [...(await markets()).entries()].filter(([, market]) => market.ordersPaused).map(([id]) => id)
    if (pausedMarkets.length > 0) {
      where.push(`(market_id IS NULL OR market_id NOT IN (${pausedMarkets.map(() => '?').join(', ')}))`)
      params.push(...pausedMarkets)
    }
  }

  if (query.fulfilment)
    where.push(`${FULFILMENT_COLUMNS[query.fulfilment]} = 1`)

  if (query.service)
    where.push(`${FULFILMENT_COLUMNS[query.service]} = 1`)

  if (typeof query.maxPriceTier === 'number' && Number.isFinite(query.maxPriceTier)) {
    // A place with no tier recorded reads as the middle one, as its card does.
    where.push('COALESCE(NULLIF(price_tier, 0), 2) <= ?')
    params.push(Math.max(1, Math.min(4, Math.round(query.maxPriceTier))))
  }

  if (typeof query.minRating === 'number' && Number.isFinite(query.minRating) && query.minRating > 0) {
    where.push('rating_average >= ?')
    params.push(query.minRating)
  }

  if (query.hasPromo) {
    where.push(`EXISTS (
      SELECT 1 FROM coupons
      WHERE coupons.business_id = businesses.id AND coupons.is_active = 1
        AND (coupons.end_date IS NULL OR coupons.end_date = '' OR coupons.end_date >= ?)
    )`)
    params.push(nowIso)
  }

  const columns = words.length > 0 || (query.tasteTerms?.length ?? 0) > 0 ? [...DISCOVERY_COLUMNS, 'description'] : DISCOVERY_COLUMNS
  return await db.unsafe(
    `SELECT ${columns.join(', ')} FROM businesses WHERE ${where.join(' AND ')}`,
    params,
  ).execute() as Row[]
}

/**
 * The exact circle, with each place's distance. Narrowed first so any product
 * scan stays local. A null radius (a map view) measures without cutting.
 */
export function withinRadius(rows: Row[], centre: { latitude: number, longitude: number } | null, radius: number | null): Array<{ row: Row, distanceMeters: number | null }> {
  const inRadius: Array<{ row: Row, distanceMeters: number | null }> = []
  for (const row of rows) {
    let distanceMeters: number | null = null
    if (centre) {
      distanceMeters = Math.round(distanceInMeters(centre, { latitude: Number(row.latitude), longitude: Number(row.longitude) }))
      if (radius !== null && distanceMeters > radius)
        continue
    }
    inRadius.push({ row, distanceMeters })
  }
  return inRadius
}

function addDietaryTags(dietaryTagsByBiz: Map<number, Set<string>>, bizId: number, tags: string[]): void {
  if (tags.length === 0)
    return
  let tagSet = dietaryTagsByBiz.get(bizId)
  if (!tagSet) {
    tagSet = new Set<string>()
    dietaryTagsByBiz.set(bizId, tagSet)
  }
  for (const tag of tags)
    tagSet.add(tag)
}

async function candidateSignals(candidateIds: number[], filters: ProductFilters, now: Date, marketplaceCfg: MarketplaceConfig): Promise<CandidateSignals> {
  const signals: CandidateSignals = {
    matchingDishesByBiz: new Map(),
    dietaryTagsByBiz: new Map(),
    dietaryQualifiedBizIds: new Set(),
    promoBizIds: new Set(),
    fiveStarCountByBiz: new Map(),
    surplusCountByBiz: new Map(),
  }
  if (candidateIds.length === 0)
    return signals

  const idChunks = chunkIds(candidateIds)
  const { words, wantedDietary, excludedAllergens } = filters
  // Dishes: a full scan only when text, dietary, or allergen filtering needs them; lightweight dietary tags otherwise.
  if (words.length > 0 || wantedDietary.length > 0 || excludedAllergens.length > 0)
    await scanDishes(idChunks, filters, signals)
  else
    await scanDietaryTags(idChunks, signals)

  await readOfferSignals(idChunks, now, marketplaceCfg, signals)
  return signals
}

/** Each candidate's dietary tags, which of them pass the dietary and allergen filters, and up to four dishes matching the words. */
async function scanDishes(idChunks: number[][], { words, wantedDietary, excludedAllergens }: ProductFilters, signals: CandidateSignals): Promise<void> {
  const productRows = (await Promise.all(idChunks.map(chunk =>
    db.selectFrom('products')
      .where('business_id', 'in', chunk)
      .where('is_available', '=', 1)
      .where('archived_at', 'is', null)
      .select(['id', 'business_id', 'name', 'description', 'price', 'allergens', 'dietary_tags'] as never)
      .execute() as unknown as Promise<Row[]>,
  ))).flat()

  for (const p of productRows) {
    const bizId = Number(p.business_id)
    const pName = String(p.name ?? '')
    const pDesc = String(p.description ?? '')
    const tags = parseJsonStringArray(p.dietary_tags)
    const normTags = tags.map(t => t.replace(/[-_\s]+/g, '-'))
    const allergens = parseJsonStringArray(p.allergens)

    addDietaryTags(signals.dietaryTagsByBiz, bizId, tags)

    const passesDietary = wantedDietary.every(req => normTags.includes(req))
    const passesAllergens = excludedAllergens.every(excl => !allergens.includes(excl))
    if (passesDietary && passesAllergens)
      signals.dietaryQualifiedBizIds.add(bizId)

    if (words.length > 0 && passesDietary && passesAllergens) {
      const dishHaystack = foldSearchText(`${pName} ${pDesc} ${tags.join(' ')}`)
      if (matchesDiscoveryWords(words, dishHaystack)) {
        const list = signals.matchingDishesByBiz.get(bizId) ?? []
        if (list.length < 4)
          list.push({ id: Number(p.id), name: pName, priceCents: Number(p.price ?? 0) })
        signals.matchingDishesByBiz.set(bizId, list)
      }
    }
  }
}

/** Dietary tags only, skipping descriptions and allergens, for browse views. */
async function scanDietaryTags(idChunks: number[][], signals: CandidateSignals): Promise<void> {
  const tagRows = (await Promise.all(idChunks.map((chunk) => {
    const ph = chunk.map(() => '?').join(',')
    return db.unsafe(`
      SELECT business_id, dietary_tags
      FROM products
      WHERE business_id IN (${ph})
        AND is_available = 1
        AND archived_at IS NULL
        AND dietary_tags IS NOT NULL
        AND dietary_tags != '[]'
        AND dietary_tags != ''
    `, chunk).execute() as unknown as Promise<Array<{ business_id: number, dietary_tags: string }>>
  }))).flat()

  for (const row of tagRows)
    addDietaryTags(signals.dietaryTagsByBiz, Number(row.business_id), parseJsonStringArray(row.dietary_tags))
}

/** Active promo codes, local five-star reviews and rescue bags on offer, per candidate. */
async function readOfferSignals(idChunks: number[][], now: Date, marketplaceCfg: MarketplaceConfig, signals: CandidateSignals): Promise<void> {
  const nowIso = now.toISOString()
  const [rawCoupons, rawFiveStars, rawSurplus] = await Promise.all([
    Promise.all(idChunks.map((chunk) => {
      const ph = chunk.map(() => '?').join(',')
      return db.unsafe(`
        SELECT DISTINCT business_id
        FROM coupons
        WHERE business_id IN (${ph})
          AND is_active = 1
          AND (end_date IS NULL OR end_date = '' OR end_date >= ?)
      `, [...chunk, nowIso]).execute() as unknown as Promise<Array<{ business_id: number }>>
    })).then(parts => parts.flat()),
    Promise.all(idChunks.map((chunk) => {
      const ph = chunk.map(() => '?').join(',')
      return db.unsafe(`
        SELECT business_id, COUNT(*) AS n
        FROM business_reviews
        WHERE business_id IN (${ph})
          AND is_published = 1
          AND deleted_at IS NULL
          AND rating >= 5
        GROUP BY business_id
      `, chunk).execute() as unknown as Promise<Array<{ business_id: number, n: number }>>
    })).then(parts => parts.flat()),
    marketplaceCfg.features.rescueBags
      ? Promise.all(idChunks.map(chunk => availableSurplusBusinessIds(chunk, now, marketplaceCfg.surplus.autoExpirePastWindow))).then(parts => parts.flat())
      : [],
  ])
  for (const c of rawCoupons)
    signals.promoBizIds.add(Number(c.business_id))
  for (const fs of rawFiveStars)
    signals.fiveStarCountByBiz.set(Number(fs.business_id), Number(fs.n ?? 0))
  for (const businessId of rawSurplus)
    signals.surplusCountByBiz.set(businessId, (signals.surplusCountByBiz.get(businessId) ?? 0) + 1)
}

/** The filters that need the menus, coupons, reviews or the words: dietary, promos, rescue bags, locals' seal, taste, text. */
function passesCandidateFilters(row: Row, query: BusinessSearchQuery, { words, wantedDietary, excludedAllergens, tasteTerms, cuisines }: ProductFilters, signals: CandidateSignals, marketplaceCfg: MarketplaceConfig): boolean {
  const bizId = Number(row.id)
  if ((wantedDietary.length > 0 || excludedAllergens.length > 0) && !signals.dietaryQualifiedBizIds.has(bizId))
    return false

  if (query.hasPromo && !signals.promoBizIds.has(bizId))
    return false

  const hasRescueBag = (signals.surplusCountByBiz.get(bizId) ?? 0) > 0
  if (query.rescueOnly && !hasRescueBag)
    return false

  if (query.offersOnly && !hasRescueBag && !signals.promoBizIds.has(bizId))
    return false

  if (query.localsOnly) {
    const fiveStars = signals.fiveStarCountByBiz.get(bizId) ?? 0
    if (!evaluateConfigurableLocalsSeal(fiveStars, Number(row.rating_average ?? 0), Number(row.rating_count ?? 0), marketplaceCfg))
      return false
  }

  // Any of the cuisines, not all: checking Italian and Chinese means either
  // would do. In code rather than SQL, whose LOWER folds ASCII alone and
  // would miss "Ägyptisch" for "ägyptisch".
  if (cuisines.length > 0) {
    const written = String(row.cuisine ?? '').toLowerCase()
    if (!cuisines.some(value => written.includes(value)))
      return false
  }

  if (tasteTerms.length > 0) {
    const tags = [...(signals.dietaryTagsByBiz.get(bizId) ?? [])]
    const haystack = foldSearchText([row.name, row.cuisine, row.city, row.description, ...tags].map(value => String(value ?? '')).join(' '))
    if (!matchesTaste(tasteTerms, haystack))
      return false
  }

  if (words.length > 0) {
    const haystack = foldSearchText([row.name, row.cuisine, row.description, row.city].map(value => String(value ?? '')).join(' '))
    const textMatch = matchesDiscoveryWords(words, haystack)
    const dishMatch = (signals.matchingDishesByBiz.get(bizId)?.length ?? 0) > 0
    if (!textMatch && !dishMatch)
      return false
  }

  return true
}

/**
 * One candidate as a search result, or null when the ETA, delivery fee,
 * service or orderable filter leaves it out. Open now is the caller's.
 */
function searchMatch(
  { row, distanceMeters }: { row: Row, distanceMeters: number | null },
  query: BusinessSearchQuery,
  orderableOnly: boolean | undefined,
  signals: CandidateSignals,
  hoursByBusiness: Awaited<ReturnType<typeof loadHours>>,
  marketContexts: Awaited<ReturnType<typeof markets>>,
  marketplaceCfg: MarketplaceConfig,
  now: Date,
): BusinessSearchMatch | null {
  const bizId = Number(row.id)
  const market = marketContexts.get(Number(row.market_id))
  const marketPaused = market?.ordersPaused ?? false
  const kitchenPaused = isKitchenPausedNow(row.orders_paused_until, now.getTime())
  const ordersPaused = marketPaused || kitchenPaused
  if (orderableOnly && ordersPaused)
    return null

  const isPartner = Number(row.is_partner) === 1
  // A tab for a service hides the partner that has stopped taking orders.
  if (query.service && isPartner && ordersPaused)
    return null

  const status = openStatus(hoursByBusiness.get(bizId) ?? [], market?.timezone ?? marketTimezone(), now)

  const basePrep = Number(row.prep_time_minutes ?? 0)
  const busyBump = Math.max(0, Number(row.busy_prep_bump_minutes ?? 0))
  const effectivePrep = basePrep + busyBump
  const travelMin = distanceMeters != null ? Math.max(6, Math.round((distanceMeters / 1000) * 3.5)) : 12
  const estimatedEtaMinutes = (effectivePrep || 20) + (query.fulfilment === 'pickup' ? 0 : travelMin)

  // An arrival time is a promise only a place taking orders can make.
  if (typeof query.maxEtaMinutes === 'number' && Number.isFinite(query.maxEtaMinutes) && query.maxEtaMinutes > 0
    && (!isPartner || ordersPaused || estimatedEtaMinutes > query.maxEtaMinutes))
    return null

  const point = publicCoordinates(row.latitude, row.longitude, row.type)
  const isClaimed = isPartner || Number(row.is_claimed ?? 0) === 1
  const offersDelivery = Number(row.offers_delivery) === 1
  const computedDeliveryFeeCents = isPartner && offersDelivery && distanceMeters !== null
    ? deliveryFee(distanceMeters)
    : 0

  if (typeof query.maxDeliveryFeeCents === 'number' && Number.isFinite(query.maxDeliveryFeeCents)) {
    if (!isPartner || ordersPaused || !offersDelivery || computedDeliveryFeeCents > query.maxDeliveryFeeCents)
      return null
  }

  return {
    id: bizId,
    name: String(row.name),
    slug: String(row.slug),
    type: String(row.type),
    cuisine: String(row.cuisine ?? ''),
    // Read for the page alone, once it is cut (pageCards).
    description: '',
    address: '',
    city: String(row.city ?? ''),
    latitude: point.latitude,
    longitude: point.longitude,
    approximateLocation: point.approximate,
    priceTier: Number(row.price_tier ?? 2),
    currency: market?.currency || FALLBACK_CURRENCY,
    ratingAverage: Number(row.rating_average ?? 0),
    ratingCount: Number(row.rating_count ?? 0),
    localFiveStarCount: signals.fiveStarCountByBiz.get(bizId) ?? 0,
    localsRecommended: evaluateConfigurableLocalsSeal(
      signals.fiveStarCountByBiz.get(bizId) ?? 0,
      Number(row.rating_average ?? 0),
      Number(row.rating_count ?? 0),
      marketplaceCfg,
    ),
    activeSurplusCount: signals.surplusCountByBiz.get(bizId) ?? 0,
    isPartner,
    isClaimed,
    ordersPaused,
    offersDelivery,
    offersPickup: Number(row.offers_pickup) === 1,
    offersDineIn: Number(row.offers_dine_in) === 1,
    prepTimeMinutes: effectivePrep,
    estimatedEtaMinutes,
    deliveryFeeCents: computedDeliveryFeeCents,
    hasActivePromo: signals.promoBizIds.has(bizId),
    dietaryTags: [...(signals.dietaryTagsByBiz.get(bizId) ?? [])],
    inStorePriceGuarantee: isPartner,
    acceptsWaitlist: Number(row.accepts_waitlist ?? 0) === 1,
    matchingDishes: signals.matchingDishesByBiz.get(bizId) ?? [],
    distanceMeters,
    openState: status.state,
    closesInMinutes: status.closesInMinutes,
    opensInMinutes: status.opensInMinutes,
  }
}

/** The page's cards: the description and address read for these places alone, the look, and an uploaded hero photo. */
async function pageCards(pageSlice: BusinessSearchMatch[]) {
  const sliceIds = pageSlice.map(r => r.id)
  const heroes = await heroPhotos(sliceIds)
  if (sliceIds.length > 0) {
    const texts = await db.selectFrom('businesses')
      .where('id', 'in', sliceIds)
      .select(['id', 'type', 'description', 'address'])
      .execute() as unknown as Array<{ id: number, type: string, description: string | null, address: string | null }>
    const placeById = new Map(pageSlice.map(place => [place.id, place]))
    for (const row of texts) {
      const place = placeById.get(Number(row.id))
      if (!place)
        continue
      place.description = String(row.description ?? '')
      place.address = publicAddress(row.address, row.type)
    }
  }

  return pageSlice.map((place) => {
    const visual = visualFor(place)
    const uploadedHero = heroes.get(place.id)
    return {
      ...place,
      ...visual,
      ...(uploadedHero ? { photo: uploadedHero, photoSrcset: '' } : {}),
    }
  })
}

/** Each place's first uploaded photo, for the places that have one. */
async function heroPhotos(ids: number[]): Promise<Map<number, string>> {
  const heroes = new Map<number, string>()
  for (const chunk of chunkIds(ids)) {
    const photos = await db.selectFrom('business_photos')
      .where('business_id', 'in', chunk)
      .orderBy('position', 'asc')
      .orderBy('id', 'asc')
      .select(['business_id', 'url'])
      .execute() as unknown as Array<{ business_id: number, url: string }>
    for (const photo of photos) {
      if (!heroes.has(Number(photo.business_id)))
        heroes.set(Number(photo.business_id), String(photo.url))
    }
  }
  return heroes
}

function sortResults(results: BusinessSearchMatch[], sort: 'distance' | 'rating' | 'name' | 'recommended' | 'eta' | 'delivery_fee'): void {
  if (sort === 'name') {
    results.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
    return
  }

  if (sort === 'eta') {
    results.sort((a, b) =>
      Number(b.isPartner && !b.ordersPaused) - Number(a.isPartner && !a.ordersPaused)
      || a.estimatedEtaMinutes - b.estimatedEtaMinutes
      || (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity)
      || a.id - b.id)
    return
  }

  if (sort === 'delivery_fee') {
    results.sort((a, b) =>
      Number(b.isPartner && b.offersDelivery && !b.ordersPaused) - Number(a.isPartner && a.offersDelivery && !a.ordersPaused)
      || a.deliveryFeeCents - b.deliveryFeeCents
      || (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity)
      || a.id - b.id)
    return
  }

  if (sort === 'recommended') {
    const scores = new Map(results.map(item => [item.id, recommendedScore(item)]))
    results.sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || a.name.localeCompare(b.name) || a.id - b.id)
    return
  }

  if (sort === 'rating') {
    results.sort((a, b) =>
      b.ratingAverage - a.ratingAverage
      || b.ratingCount - a.ratingCount
      || Number(b.isPartner && !b.ordersPaused) - Number(a.isPartner && !a.ordersPaused)
      || a.name.localeCompare(b.name)
      || a.id - b.id)
    return
  }

  results.sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity) || a.name.localeCompare(b.name) || a.id - b.id)
}

type MarketContext = { timezone: string, currency: string, ordersPaused: boolean }

/*
 * Markets, cached for a few seconds in this process.
 *
 * Pausing a market's orders calls `invalidateMarketsCache` after it commits,
 * and is served by the same single web process as discovery (see the note
 * on stream caps in Order/tracking-stream.ts). A market opened for a new
 * listing is read on first sight, since the cache does not hold it. The TTL
 * covers a write from anywhere else, such as the admin model pages or a
 * console command.
 */
const MARKET_CACHE_TTL_MS = 15_000
let marketsCache: { dbKey: string, expiresAt: number, value: Map<number, MarketContext> } | null = null

export function invalidateMarketsCache(): void {
  marketsCache = null
}

async function markets(wanted?: number): Promise<Map<number, MarketContext>> {
  const isTest = process.env.NODE_ENV === 'test' || process.env.APP_ENV === 'testing'
  const dbKey = String(process.env.DB_DATABASE_PATH ?? '')
  const now = Date.now()
  // A market the cache has not seen is newer than the cache: read again.
  if (!isTest && marketsCache && marketsCache.dbKey === dbKey && marketsCache.expiresAt > now
    && (wanted === undefined || marketsCache.value.has(wanted)))
    return marketsCache.value

  const rows = await db.selectFrom('markets')
    .select(['id', 'timezone', 'currency', 'orders_paused'])
    .execute()

  const map = new Map(rows.map(row => [Number(row.id), {
    timezone: marketTimezone(row.timezone),
    currency: row.currency || FALLBACK_CURRENCY,
    ordersPaused: Number(row.orders_paused) === 1,
  }]))

  if (!isTest)
    marketsCache = { dbKey, expiresAt: now + MARKET_CACHE_TTL_MS, value: map }

  return map
}

const FALLBACK_CURRENCY = 'usd'

async function marketFor(marketId: unknown): Promise<MarketContext> {
  const id = Number(marketId)
  if (!Number.isFinite(id) || id <= 0)
    return { timezone: marketTimezone(), currency: FALLBACK_CURRENCY, ordersPaused: false }

  const all = await markets(id)
  return all.get(id) ?? { timezone: marketTimezone(), currency: FALLBACK_CURRENCY, ordersPaused: false }
}

export interface DishSentimentBadge {
  productId: number
  name: string
  orderCount: number
  thumbsUp: number
  thumbsDown: number
  approvalPercent: number | null
  badge: 'crowd_favorite' | 'most_ordered' | null
}

/**
 * Just enough of a listed business to act on it: its id and whether it is one
 * of the partners. For a route that needs the row, not the page - the page
 * (`businessBySlug`) loads hours, menu, photos and dish stats.
 */
export async function businessRefBySlug(slug: string): Promise<{ id: number, slug: string, name: string, isPartner: boolean } | null> {
  const row = await db.selectFrom('businesses')
    .where('slug', '=', String(slug))
    .where('deleted_at', 'is', null)
    .select(['id', 'slug', 'name', 'is_partner'])
    .executeTakeFirst() as { id: number, slug: string, name: string, is_partner: number | null } | undefined
  return row ? { id: Number(row.id), slug: String(row.slug), name: String(row.name), isPartner: Number(row.is_partner) === 1 } : null
}

/** One business with everything its page needs. */
/** One place's page: the listing, its menu by section, what locals think of it, and how it takes orders now. */
export interface BusinessDetails {
  business: Record<string, unknown>
  currency: string
  ordersPaused: boolean
  effectivePrepMinutes: number
  acceptsWaitlist: boolean
  inStorePriceGuarantee: boolean
  localFiveStarCount: number
  localsRecommended: boolean
  story: BusinessStory | null
  features: BusinessFeatureSettings
  loyaltyProgram: { targetStamps: number, rewardCents: number, rewardPercent: number, minOrderCents: number } | null
  photos: Awaited<ReturnType<typeof listBusinessPhotos>>
  topDishes: DishSentimentBadge[]
  hours: OpeningInterval[]
  status: ReturnType<typeof openStatus>
  menu: Array<{ section: string, items: Array<Record<string, unknown>> }>
  diningProfile: ReturnType<typeof diningProfileFor>
}

export async function businessBySlug(slug: string, now = new Date(), locale?: string): Promise<BusinessDetails | null> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return null

  const businessId = Number(business.id)
  // The reviews themselves are paged by `GET /businesses/{slug}/reviews`; the
  // page needs only how many locals gave five stars.
  const [hoursMap, market, products, fiveStarRows, photos, statsByProduct, marketplaceCfg] = await Promise.all([
    loadHours([businessId]),
    marketFor(business.market_id),
    menuProducts(businessId),
    db.unsafe('SELECT COUNT(*) AS total FROM business_reviews WHERE business_id = ? AND is_published = 1 AND rating >= 5', [businessId])
      .execute() as unknown as Promise<Array<{ total?: number }>>,
    listBusinessPhotos(businessId),
    dishStatsFor(businessId),
    getMarketplaceConfig(),
  ])
  const productCatIds = [...new Set(products.map(p => Number(p.category_id ?? 0)).filter(id => id > 0))]
  const rawCategories = productCatIds.length > 0
    ? await db.selectFrom('categories').where('id', 'in', productCatIds).selectAll().execute()
    : []

  const categories = rawCategories as Array<Record<string, unknown>>
  const availability = await menuAvailability(businessId, localTime(now, market.timezone))

  const hours = hoursMap.get(businessId) ?? []
  const status = openStatus(hours, market.timezone, now)
  const { menu, topDishes } = placeMenu(business, products, categories, statsByProduct, availability)

  const features = parseBusinessFeatures(business.features_json)
  const kitchenPaused = isKitchenPausedNow(business.orders_paused_until, now.getTime())
  const effectivePrepMinutes = Math.max(5, Number(business.prep_time_minutes ?? 20)) + Math.max(0, Number(business.busy_prep_bump_minutes ?? 0))
  const localFiveStarCount = Number(fiveStarRows[0]?.total ?? 0)
  const localsRecommended = evaluateConfigurableLocalsSeal(
    localFiveStarCount,
    Number(business.rating_average ?? 0),
    Number(business.rating_count ?? 0),
    marketplaceCfg,
  )

  return {
    business,
    currency: market.currency,
    ordersPaused: market.ordersPaused || kitchenPaused,
    effectivePrepMinutes,
    acceptsWaitlist: Number(business.accepts_waitlist ?? 0) === 1 || features.waitlistEnabled,
    inStorePriceGuarantee: Number(business.is_partner) === 1,
    localFiveStarCount,
    localsRecommended,
    story: marketplaceCfg.features.restaurantStory && features.storyEnabled ? storyFromRow(business) : null,
    features,
    loyaltyProgram: loyaltyProgramFor(business, features, marketplaceCfg),
    photos,
    topDishes,
    hours,
    status,
    menu,
    diningProfile: diningProfileFor(business, market.currency, locale),
  }
}

interface DishStats { orderCount: number, thumbsUp: number, thumbsDown: number, approvalPercent: number | null }

/** How often each dish was ordered and how buyers rated it, from orders that were not cancelled or refunded. */
async function dishStatsFor(businessId: number): Promise<Map<number, DishStats>> {
  const rows = await db.unsafe(`
    SELECT
      oi.product_id,
      SUM(oi.quantity) AS order_count,
      SUM(CASE WHEN oi.rating = 1 THEN 1 ELSE 0 END) AS thumbs_up,
      SUM(CASE WHEN oi.rating = -1 THEN 1 ELSE 0 END) AS thumbs_down
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE o.business_id = ?
      AND o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND oi.product_id IS NOT NULL
    GROUP BY oi.product_id
  `, [businessId]).execute() as unknown as Array<{ product_id: number, order_count: number, thumbs_up: number, thumbs_down: number }>

  const statsByProduct = new Map<number, DishStats>()
  for (const row of rows) {
    const up = Number(row.thumbs_up ?? 0)
    const down = Number(row.thumbs_down ?? 0)
    const votes = up + down
    statsByProduct.set(Number(row.product_id), {
      orderCount: Number(row.order_count ?? 0),
      thumbsUp: up,
      thumbsDown: down,
      approvalPercent: votes > 0 ? Math.round((up / votes) * 100) : null,
    })
  }
  return statsByProduct
}

/** The menu by section, each dish with its photo, availability and sentiment badge, and the five dishes locals like best. */
function placeMenu(
  business: Record<string, unknown>,
  products: Awaited<ReturnType<typeof menuProducts>>,
  categories: Array<Record<string, unknown>>,
  statsByProduct: Map<number, DishStats>,
  availability: Awaited<ReturnType<typeof menuAvailability>>,
): { menu: BusinessDetails['menu'], topDishes: DishSentimentBadge[] } {
  const categoryById = new Map(categories.map(c => [Number(c.id), c]))
  const sections = new Map<string, { position: number, items: Array<Record<string, unknown>> }>()
  const dishBadges: DishSentimentBadge[] = []

  for (const product of products) {
    const productId = Number(product.id)
    const category = categoryById.get(Number(product.category_id))
    const name = String(category?.name ?? 'Menu')
    const position = Number(category?.display_order ?? 99)
    const section = sections.get(name) ?? { position, items: [] }

    const dish = dishPhotoFor(String(product.name ?? ''), String(business.cuisine ?? ''))
    const uploadedUrl = typeof product.image_url === 'string' && product.image_url.trim().length > 0
      ? product.image_url.trim()
      : null

    const stats = statsByProduct.get(productId) ?? { orderCount: 0, thumbsUp: 0, thumbsDown: 0, approvalPercent: null }
    const badge: DishSentimentBadge['badge'] = stats.approvalPercent !== null && stats.approvalPercent >= 85 && (stats.thumbsUp + stats.thumbsDown) >= 3
      ? 'crowd_favorite'
      : stats.orderCount >= 5
        ? 'most_ordered'
        : null

    if (stats.orderCount > 0 || stats.thumbsUp > 0) {
      dishBadges.push({
        productId,
        name: String(product.name ?? ''),
        orderCount: stats.orderCount,
        thumbsUp: stats.thumbsUp,
        thumbsDown: stats.thumbsDown,
        approvalPercent: stats.approvalPercent,
        badge,
      })
    }

    section.items.push({
      ...product,
      dietaryTags: parseJsonStringArray(product.dietary_tags),
      allergenList: parseJsonStringArray(product.allergens),
      availableAtMenuTime: availability.available(productId, Number(product.category_id)),
      timed: availability.timed(productId, Number(product.category_id)),
      photo: uploadedUrl ?? dish.photo,
      photoSrcset: uploadedUrl ? '' : dish.photoSrcset,
      photoBlur: dish.photoBlur,
      orderCount: stats.orderCount,
      thumbsUp: stats.thumbsUp,
      thumbsDown: stats.thumbsDown,
      approvalPercent: stats.approvalPercent,
      badge,
    })

    sections.set(name, section)
  }

  const menu = [...sections.entries()]
    .sort((a, b) => a[1].position - b[1].position)
    .map(([section, value]) => ({ section, items: value.items }))

  const topDishes = dishBadges
    .sort((a, b) => (b.thumbsUp - a.thumbsUp) || (b.orderCount - a.orderCount))
    .slice(0, 5)

  return { menu, topDishes }
}

/** The stamp card a place runs, when the marketplace and the place both have loyalty on and it rewards something. */
function loyaltyProgramFor(business: Record<string, unknown>, features: BusinessFeatureSettings, marketplaceCfg: Awaited<ReturnType<typeof getMarketplaceConfig>>): BusinessDetails['loyaltyProgram'] {
  const targetStamps = Number(business.loyalty_target_stamps ?? 0)
  const rewardCents = Number(business.loyalty_reward_cents ?? 0)
  const rewardPercent = Number(business.loyalty_reward_percent ?? 0)
  return marketplaceCfg.features.loyalty && features.loyaltyEnabled && targetStamps > 0 && (rewardCents > 0 || rewardPercent > 0)
    ? { targetStamps, rewardCents, rewardPercent, minOrderCents: Number(business.loyalty_min_order_cents ?? 0) }
    : null
}
