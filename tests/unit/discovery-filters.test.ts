import { describe, expect, test } from 'bun:test'
import { businessSearchQueryFrom } from '../../app/Actions/Business/search-params'
import {
  DEFAULT_DISCOVERY_FILTERS,
  advancedFilterCount,
  discoveryApiParams,
  discoveryFiltersFromPage,
  parseDiscoveryBounds,
  writeDiscoveryFiltersToPage,
} from '../../app/Shared/discovery-filters'
import { matchesTaste } from '../../app/Shared/discovery-search'

/**
 * The Discover filters travel in two spellings: the page address a buyer
 * shares, and the endpoint request the browser makes. The server view renders
 * the first page from the address, so the request it implies has to be the
 * one the browser would make, character for character, or the browser asks
 * again for what it was already given.
 */

const AREA = { latitude: 52.52, longitude: 13.405, radiusMeters: 18_000 }

describe('the page address', () => {
  test('an empty address is every default', () => {
    expect(discoveryFiltersFromPage(new URLSearchParams())).toEqual({ ...DEFAULT_DISCOVERY_FILTERS })
  })

  test('reads every filter it writes, and writes nothing for a default', () => {
    const filters = {
      ...DEFAULT_DISCOVERY_FILTERS,
      q: 'ramen',
      type: 'restaurant',
      fulfilment: 'pickup' as const,
      openNow: true,
      partners: true,
      followed: true,
      locals: true,
      rescue: true,
      taste: true,
      offers: true,
      maxEta: 30,
      maxFee: 200,
      dietary: ['vegan', 'halal'],
      cuisines: ['mexican'],
      maxPrice: 2,
      minRating: 4.5,
      sort: 'rating' as const,
    }

    const written = writeDiscoveryFiltersToPage(new URLSearchParams('region=berlin'), filters)

    expect(written.get('region')).toBe('berlin')
    expect(discoveryFiltersFromPage(written)).toEqual(filters)
    expect(writeDiscoveryFiltersToPage(new URLSearchParams('region=berlin&partners=1'), { ...DEFAULT_DISCOVERY_FILTERS }).toString()).toBe('region=berlin')
  })

  test('a value it does not know is the default, not an error', () => {
    const filters = discoveryFiltersFromPage(new URLSearchParams('fulfilment=teleport&sort=random&maxPrice=9&maxEta=-5'))

    expect(filters.fulfilment).toBe('')
    expect(filters.sort).toBe('distance')
    expect(filters.maxPrice).toBe(4)
    expect(filters.maxEta).toBe(0)
  })

  test('the older promo flag still means offers', () => {
    expect(discoveryFiltersFromPage({ has_promo: '1' }).offers).toBe(true)
  })

  test('the Filters button counts what sits behind it', () => {
    expect(advancedFilterCount({ ...DEFAULT_DISCOVERY_FILTERS, cuisines: ['a', 'b'], maxPrice: 3, offers: true, partners: true })).toBe(4)
  })
})

describe('the endpoint request', () => {
  test('the same filters always make the same string', () => {
    const filters = discoveryFiltersFromPage(new URLSearchParams('when=open&cuisines=thai&q=curry'))

    expect(discoveryApiParams(filters, AREA).toString()).toBe(discoveryApiParams({ ...filters }, AREA).toString())
    expect(discoveryApiParams(filters, AREA).toString())
      .toBe('lat=52.52&lng=13.405&radius=18000&q=curry&open_now=confirmed&cuisines=thai&sort=distance&limit=60')
  })

  test('reads back on the server as the search the page asked for', () => {
    const filters = {
      ...DEFAULT_DISCOVERY_FILTERS,
      fulfilment: 'delivery' as const,
      partners: true,
      maxEta: 30,
      maxFee: 400,
      dietary: ['vegan'],
      cuisines: ['thai', 'lao'],
      maxPrice: 3,
      minRating: 4,
      sort: 'eta' as const,
    }
    const bounds = { south: 52.4, west: 13.3, north: 52.6, east: 13.5 }

    const query = businessSearchQueryFrom(Object.fromEntries(discoveryApiParams(filters, AREA, { bounds, offset: 60 })))

    expect(query).toMatchObject({
      latitude: 52.52,
      longitude: 13.405,
      radiusMeters: 18_000,
      bounds,
      service: 'delivery',
      partnersOnly: true,
      maxEtaMinutes: 30,
      maxDeliveryFeeCents: 400,
      dietary: ['vegan'],
      cuisines: ['thai', 'lao'],
      maxPriceTier: 3,
      minRating: 4,
      sort: 'eta',
      limit: 60,
      offset: 60,
    })
    // The tab is a service, not the partner-only fulfilment the apps use.
    expect(query.fulfilment).toBeUndefined()
  })
})

describe('a map view', () => {
  test('four coordinates in order, or nothing', () => {
    expect(parseDiscoveryBounds('52.4,13.3,52.6,13.5')).toEqual({ south: 52.4, west: 13.3, north: 52.6, east: 13.5 })
    expect(parseDiscoveryBounds('52.6,13.3,52.4,13.5')).toBeNull()
    expect(parseDiscoveryBounds('52.4,13.3,52.6')).toBeNull()
    expect(parseDiscoveryBounds('a,b,c,d')).toBeNull()
    expect(parseDiscoveryBounds(undefined)).toBeNull()
  })

  test('a view zoomed out past a few degrees is narrowed around its middle', () => {
    expect(parseDiscoveryBounds('40,0,60,20')).toEqual({ south: 48, west: 8, north: 52, east: 12 })
  })
})

describe('taste', () => {
  test('any favourite, with underscores read as spaces', () => {
    expect(matchesTaste(['farm_fresh', 'ramen'], 'farm fresh eggs')).toBe(true)
    expect(matchesTaste(['tacos'], 'steak house')).toBe(false)
    expect(matchesTaste([], 'anything')).toBe(false)
  })
})
