/**
 * The Discover page's filters, in the two spellings they travel in.
 *
 * A filter lives in the page address (`/discover?partners=1&maxEta=30`), so
 * a shared link and the Back button restore it, and it is answered by the
 * discovery endpoint (`/api/businesses?partners_only=1&max_eta=30`), which
 * filters, counts and pages on the server. The server view renders the first
 * page from the address, and the browser asks the endpoint after every
 * change, so both sides read and write through these functions: the page
 * rendered on the server and the request the browser would make for the same
 * address are the same string, and the browser does not ask again for what
 * it was already given.
 *
 * Pure, so the server view, the endpoint, the browser and the tests share it.
 */

import { parseCoordinates } from '@stacksjs/commerce/geo'

export const DISCOVERY_PAGE_SIZE = 60

/** The widest map view the endpoint answers, in degrees, so a zoomed-out map does not read a continent. */
export const MAX_BOUNDS_SPAN_DEGREES = 4

export const DISCOVERY_SORTS = ['recommended', 'distance', 'eta', 'delivery_fee', 'rating', 'name'] as const
export type DiscoverySort = typeof DISCOVERY_SORTS[number]

export const DISCOVERY_SERVICES = ['delivery', 'pickup', 'dinein'] as const
export type DiscoveryService = typeof DISCOVERY_SERVICES[number]

export interface DiscoveryBounds {
  south: number
  west: number
  north: number
  east: number
}

export interface DiscoveryArea {
  latitude: number
  longitude: number
  radiusMeters: number
}

export interface DiscoveryFilters {
  q: string
  type: string
  /** The service tab: places offering it whose kitchen is taking orders. Empty for every place. */
  fulfilment: DiscoveryService | ''
  /** Only places whose hours say they are open right now. */
  openNow: boolean
  partners: boolean
  /** Places people the signed-in buyer follows rated or listed. */
  followed: boolean
  locals: boolean
  rescue: boolean
  /** Places matching the signed-in buyer's favourite cuisines and dietary tags. */
  taste: boolean
  offers: boolean
  /** Minutes; 0 for any. */
  maxEta: number
  /** Cents; 0 for any. */
  maxFee: number
  dietary: string[]
  cuisines: string[]
  /** 1 to 4; 4 is any price. */
  maxPrice: number
  /** 0 for any rating. */
  minRating: number
  sort: DiscoverySort
}

export const DEFAULT_DISCOVERY_FILTERS: Readonly<DiscoveryFilters> = Object.freeze({
  q: '',
  type: '',
  fulfilment: '',
  openNow: false,
  partners: false,
  followed: false,
  locals: false,
  rescue: false,
  taste: false,
  offers: false,
  maxEta: 0,
  maxFee: 0,
  dietary: [],
  cuisines: [],
  maxPrice: 4,
  minRating: 0,
  sort: 'distance',
})

type Params = URLSearchParams | Record<string, unknown>

function read(params: Params, key: string): string {
  const value = params instanceof URLSearchParams ? params.get(key) : params[key]
  return value === undefined || value === null ? '' : String(value)
}

function list(value: string): string[] {
  return [...new Set(value.split(',').map(entry => entry.trim().toLowerCase()).filter(Boolean))]
}

function positive(value: string): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

/** The filters a page address asks for; anything it does not name, or names wrongly, is the default. */
export function discoveryFiltersFromPage(params: Params): DiscoveryFilters {
  const fulfilment = read(params, 'fulfilment')
  const sort = read(params, 'sort')
  const maxPrice = Number(read(params, 'maxPrice'))

  return {
    q: read(params, 'q').trim(),
    type: read(params, 'type').trim(),
    fulfilment: (DISCOVERY_SERVICES as readonly string[]).includes(fulfilment) ? fulfilment as DiscoveryService : '',
    openNow: read(params, 'when') === 'open',
    partners: read(params, 'partners') === '1',
    followed: read(params, 'followed') === '1',
    locals: read(params, 'locals') === '1',
    rescue: read(params, 'rescue') === '1',
    taste: read(params, 'taste') === '1',
    offers: read(params, 'offers') === '1' || read(params, 'has_promo') === '1',
    maxEta: positive(read(params, 'maxEta')),
    maxFee: positive(read(params, 'maxFee')),
    dietary: list(read(params, 'dietary')),
    cuisines: list(read(params, 'cuisines')),
    maxPrice: Number.isInteger(maxPrice) && maxPrice >= 1 && maxPrice <= 4 ? maxPrice : 4,
    minRating: positive(read(params, 'minRating')),
    sort: (DISCOVERY_SORTS as readonly string[]).includes(sort) ? sort as DiscoverySort : 'distance',
  }
}

/**
 * Writes the filters into a page address, leaving the parameters it does not
 * own (the region, a campaign tag) as they were and dropping every default,
 * so the address of an unfiltered page stays bare.
 */
export function writeDiscoveryFiltersToPage(params: URLSearchParams, filters: DiscoveryFilters): URLSearchParams {
  const put = (key: string, value: string) => value ? params.set(key, value) : params.delete(key)
  put('q', filters.q.trim())
  put('type', filters.type)
  put('fulfilment', filters.fulfilment)
  put('when', filters.openNow ? 'open' : '')
  put('partners', filters.partners ? '1' : '')
  put('followed', filters.followed ? '1' : '')
  put('locals', filters.locals ? '1' : '')
  put('rescue', filters.rescue ? '1' : '')
  put('taste', filters.taste ? '1' : '')
  put('offers', filters.offers ? '1' : '')
  params.delete('has_promo')
  put('maxEta', filters.maxEta > 0 ? String(filters.maxEta) : '')
  put('maxFee', filters.maxFee > 0 ? String(filters.maxFee) : '')
  put('dietary', filters.dietary.join(','))
  put('cuisines', filters.cuisines.join(','))
  put('sort', filters.sort !== 'distance' ? filters.sort : '')
  put('maxPrice', filters.maxPrice < 4 ? String(filters.maxPrice) : '')
  put('minRating', filters.minRating > 0 ? String(filters.minRating) : '')
  return params
}

/** How many of the filters behind the Filters button are set, for the count on it. */
export function advancedFilterCount(filters: DiscoveryFilters): number {
  return filters.cuisines.length
    + filters.dietary.length
    + Number(filters.maxPrice < 4)
    + Number(filters.minRating > 0)
    + Number(filters.offers)
    + Number(filters.maxEta > 0)
    + Number(filters.maxFee > 0)
}

/** A map view as the endpoint reads it: `south,west,north,east`. */
export function formatDiscoveryBounds(bounds: DiscoveryBounds): string {
  const round = (value: number) => String(Math.round(value * 10_000) / 10_000)
  return [bounds.south, bounds.west, bounds.north, bounds.east].map(round).join(',')
}

/**
 * A map view from the endpoint's `bounds` parameter, or null when it is not
 * four finite coordinates in order. A view wider than the endpoint answers is
 * narrowed around its middle rather than refused, so zooming out keeps the
 * pins nearest the centre instead of dropping all of them.
 */
export function parseDiscoveryBounds(value: unknown): DiscoveryBounds | null {
  const parts = String(value ?? '').split(',')
  if (parts.length !== 4)
    return null
  const start = parseCoordinates(parts[0], parts[1])
  const end = parseCoordinates(parts[2], parts[3])
  if (!start || !end || start.latitude > end.latitude || start.longitude > end.longitude)
    return null
  const { latitude: south, longitude: west } = start
  const { latitude: north, longitude: east } = end

  const narrow = (low: number, high: number): [number, number] => {
    if (high - low <= MAX_BOUNDS_SPAN_DEGREES)
      return [low, high]
    const middle = (low + high) / 2
    return [middle - MAX_BOUNDS_SPAN_DEGREES / 2, middle + MAX_BOUNDS_SPAN_DEGREES / 2]
  }
  const [s, n] = narrow(south, north)
  const [w, e] = narrow(west, east)
  return { south: s, west: w, north: n, east: e }
}

/**
 * The endpoint request for a set of filters over an area, in one fixed
 * order, so the same filters always make the same string.
 *
 * `fulfilment` travels as `service`: the tab shows every place offering the
 * service whose kitchen is not paused, where the endpoint's `fulfilment`
 * means a partner that can take the order through Tipami.
 */
export function discoveryApiParams(
  filters: DiscoveryFilters,
  area: DiscoveryArea,
  options: { bounds?: DiscoveryBounds | null, limit?: number, offset?: number, view?: 'pins' } = {},
): URLSearchParams {
  const params = new URLSearchParams()
  const put = (key: string, value: string) => {
    if (value)
      params.set(key, value)
  }

  put('lat', String(area.latitude))
  put('lng', String(area.longitude))
  put('radius', String(area.radiusMeters))
  put('bounds', options.bounds ? formatDiscoveryBounds(options.bounds) : '')
  put('q', filters.q.trim())
  put('type', filters.type)
  put('service', filters.fulfilment)
  put('open_now', filters.openNow ? 'confirmed' : '')
  put('partners_only', filters.partners ? '1' : '')
  put('followed', filters.followed ? '1' : '')
  put('taste', filters.taste ? '1' : '')
  put('locals_only', filters.locals ? '1' : '')
  put('rescue_only', filters.rescue ? '1' : '')
  put('offers_only', filters.offers ? '1' : '')
  put('max_eta', filters.maxEta > 0 ? String(filters.maxEta) : '')
  put('max_delivery_fee', filters.maxFee > 0 ? String(filters.maxFee) : '')
  put('dietary', filters.dietary.join(','))
  put('cuisines', filters.cuisines.join(','))
  put('max_price_tier', filters.maxPrice < 4 ? String(filters.maxPrice) : '')
  put('min_rating', filters.minRating > 0 ? String(filters.minRating) : '')
  put('sort', filters.sort)
  put('view', options.view ?? '')
  put('limit', String(options.limit ?? DISCOVERY_PAGE_SIZE))
  put('offset', options.offset ? String(options.offset) : '')
  return params
}
