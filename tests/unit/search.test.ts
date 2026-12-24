import { describe, expect, test } from 'bun:test'
import { businessBySlug, invalidateMarketsCache, regionOverview, searchBusinesses, searchBusinessPage, searchBusinessPins } from '../../app/Actions/Business/search'
import { discoveryFacets } from '../../app/Actions/Business/discovery-facets'
import { getBusinesses } from '../../app/Actions/Business/endpoints'
import { factory, refreshDatabase } from '../support/database'

/**
 * Finding a place.
 *
 * This is the query the whole site is built on - the home page, /discover, the
 * map, every category tile - and until there was a database a test could write
 * to, none of it was covered. What it does is not obvious from reading it
 * either: a bounding box in SQL narrowed by an exact circle in code, text
 * matched over four columns with every word required, a soft-deleted row that
 * has to disappear from everywhere at once, and coordinates that are rounded
 * on the way out for one type and not the others.
 *
 * Each of those fails quietly. A radius that keeps the box's corners returns
 * somewhere half a mile too far and looks like a rounding error; a text search
 * that ORs its words returns every coffee shop in the county and looks like
 * bad ranking.
 */

const database = refreshDatabase()

/* Santa Monica pier, near enough. */
const CENTRE = { latitude: 34.0094, longitude: -118.4973 }

/** A point `metres` due north of the centre. */
function north(metres: number): { latitude: number, longitude: number } {
  return { latitude: CENTRE.latitude + metres / 111_320, longitude: CENTRE.longitude }
}

describe('what comes back at all', () => {
  test('a soft-deleted listing is gone from the search', async () => {
    // Curation sets `deleted_at` rather than deleting the row. Taking a
    // business down from one screen and leaving it on the search is worse than
    // not offering to take it down.
    database.seed('businesses', [
      factory.business({ slug: 'open-one', name: 'Still Here' }),
      factory.business({ slug: 'taken-down', name: 'Taken Down', deleted_at: '2026-01-01 00:00:00' }),
    ])

    const found = await searchBusinesses()

    expect(found.map(result => result.slug)).toEqual(['open-one'])
  })

  test('a type filter returns only that type', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'a-cafe', type: 'cafe' }),
      factory.business({ slug: 'a-bakery', type: 'bakery' }),
    ])

    const found = await searchBusinesses({ type: 'cafe' })

    expect(found.map(result => result.slug)).toEqual(['a-cafe'])
  })

  test('partnersOnly drops everything that cannot take an order', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'listing', is_partner: 0 }),
      factory.business({ slug: 'partner', is_partner: 1 }),
    ])

    const found = await searchBusinesses({ partnersOnly: true })

    expect(found.map(result => result.slug)).toEqual(['partner'])
  })

  test('a limit is honoured', async () => {
    database.seed('businesses', Array.from({ length: 5 }, (_, index) =>
      factory.business({ slug: `place-${index}` })))

    expect((await searchBusinesses({ limit: 3 })).length).toBe(3)
  })
})

describe('what a region has', () => {
  test('is counted over every place, with the farthest farm still on its shelf', async () => {
    database.seed('businesses', [
      ...Array.from({ length: 420 }, (_, index) => factory.business({ slug: `near-${index}`, type: 'restaurant', is_partner: index < 8 ? 1 : 0, ...north(index) })),
      factory.business({ slug: 'far-farm', type: 'farm', is_partner: 1, ...north(4000) }),
    ])
    const region = await regionOverview({ ...CENTRE, radiusMeters: 5000, sort: 'distance' })
    expect(region).toMatchObject({ total: 421, takingOrders: 9, types: [{ type: 'restaurant', count: 420 }, { type: 'farm', count: 1 }] })
    expect(region.farms.map(place => place.slug)).toEqual(['far-farm'])
    expect(region.partners.map(place => place.slug)).toEqual(['near-0', 'near-1', 'near-2', 'near-3', 'near-4', 'near-5'])
    expect(region.farms[0]!.photo).toBeTruthy()
  })
})

describe('matching words', () => {
  test('looks in the name, the cuisine, the description and the city', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'by-name', name: 'Kaffeehaus' }),
      factory.business({ slug: 'by-cuisine', name: 'A', cuisine: 'Kaffeehaus, Frühstück' }),
      factory.business({ slug: 'by-description', name: 'B', description: 'An old Kaffeehaus on the corner.' }),
      factory.business({ slug: 'by-city', name: 'C', city: 'Kaffeehaus Town' }),
      factory.business({ slug: 'unrelated', name: 'D' }),
    ])

    const found = await searchBusinesses({ q: 'kaffeehaus' })

    expect(found.map(result => result.slug).sort())
      .toEqual(['by-city', 'by-cuisine', 'by-description', 'by-name'])
  })

  test('every word has to appear, not any of them', async () => {
    // ORing the words turns "venice coffee" into every coffee shop in the
    // county, which reads as bad ranking rather than as the wrong operator.
    database.seed('businesses', [
      factory.business({ slug: 'both', name: 'Venice Coffee' }),
      factory.business({ slug: 'one-word', name: 'Venice Pizza' }),
    ])

    const found = await searchBusinesses({ q: 'venice coffee' })

    expect(found.map(result => result.slug)).toEqual(['both'])
  })

  test('case and surrounding space do not matter', async () => {
    database.seed('businesses', [factory.business({ slug: 'found', name: 'Gjelina' })])

    expect((await searchBusinesses({ q: '  GJELINA  ' })).map(r => r.slug)).toEqual(['found'])
  })
})

describe('how near it is', () => {
  test('measures the distance from the centre', async () => {
    database.seed('businesses', [factory.business({ slug: 'up-the-road', ...north(1000) })])

    const [found] = await searchBusinesses({ ...CENTRE, radiusMeters: 5000 })

    expect(found.distanceMeters).toBeGreaterThan(950)
    expect(found.distanceMeters).toBeLessThan(1050)
  })

  test('the radius is a circle, not the box around it', async () => {
    // The bounding box is what SQL can index, and it keeps its corners: a
    // place on the diagonal is inside the box and outside the radius. Without
    // the second pass the search returns somewhere up to 40% too far away,
    // which reads as a rounding error rather than a missing filter.
    const metres = 900
    const corner = {
      latitude: CENTRE.latitude + metres / 111_320,
      longitude: CENTRE.longitude + metres / (111_320 * Math.cos(CENTRE.latitude * Math.PI / 180)),
    }

    database.seed('businesses', [
      factory.business({ slug: 'inside', ...north(900) }),
      factory.business({ slug: 'on-the-diagonal', ...corner }),
    ])

    const found = await searchBusinesses({ ...CENTRE, radiusMeters: 1000 })

    // The diagonal one is ~1270m away: inside the box, outside the circle.
    expect(found.map(result => result.slug)).toEqual(['inside'])
  })

  test('somewhere beyond the radius is not returned', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'near', ...north(500) }),
      factory.business({ slug: 'far', ...north(20_000) }),
    ])

    const found = await searchBusinesses({ ...CENTRE, radiusMeters: 2000 })

    expect(found.map(result => result.slug)).toEqual(['near'])
  })

  test('without a centre there is no distance to report', async () => {
    database.seed('businesses', [factory.business({ slug: 'anywhere' })])

    const [found] = await searchBusinesses()

    expect(found.distanceMeters).toBe(null)
  })
})

describe('the order they come back in', () => {
  test('nearest first when a centre was given', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'far', ...north(3000) }),
      factory.business({ slug: 'near', ...north(300) }),
      factory.business({ slug: 'middle', ...north(1500) }),
    ])

    const found = await searchBusinesses({ ...CENTRE, radiusMeters: 10_000 })

    expect(found.map(result => result.slug)).toEqual(['near', 'middle', 'far'])
  })

  test('best rated first when there is no centre', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'ok', rating_average: 3 }),
      factory.business({ slug: 'great', rating_average: 5 }),
      factory.business({ slug: 'fine', rating_average: 4 }),
    ])

    const found = await searchBusinesses()

    expect(found.map(result => result.slug)).toEqual(['great', 'fine', 'ok'])
  })

  test('by name when asked', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'c', name: 'Charlie' }),
      factory.business({ slug: 'a', name: 'Alpha' }),
      factory.business({ slug: 'b', name: 'Bravo' }),
    ])

    const found = await searchBusinesses({ sort: 'name' })

    expect(found.map(result => result.name)).toEqual(['Alpha', 'Bravo', 'Charlie'])
  })
})

describe('what it publishes about where a place is', () => {
  test('a home kitchen loses its street and gains a rounded point', async () => {
    database.seed('businesses', [
      factory.business({
        slug: 'a-home-kitchen',
        type: 'home_kitchen',
        address: 'Palms Blvd',
        city: 'Mar Vista',
        latitude: 34.0086,
        longitude: -118.4312,
      }),
    ])

    const [found] = await searchBusinesses({ type: 'home_kitchen' })

    expect(found.address).toBe('')
    expect(found.city).toBe('Mar Vista')
    expect(found.latitude).toBe(34.01)
    expect(found.approximateLocation).toBe(true)
  })

  test('every other type keeps both', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'a-restaurant', address: 'Palms Blvd', latitude: 34.0086 }),
    ])

    const [found] = await searchBusinesses({ type: 'restaurant' })

    expect(found.address).toBe('Palms Blvd')
    expect(found.latitude).toBe(34.0086)
    expect(found.approximateLocation).toBe(false)
  })

  test('the distance is still measured from the real position', async () => {
    // Rounding for display must not cost a kilometre of accuracy in "1.2 km
    // away". A home kitchen 500m off should report ~500m, not the ~1km its
    // published coordinates would give.
    database.seed('businesses', [
      factory.business({ slug: 'near-kitchen', type: 'home_kitchen', ...north(500) }),
    ])

    const [found] = await searchBusinesses({ ...CENTRE, radiusMeters: 5000, type: 'home_kitchen' })

    expect(found.distanceMeters).toBeGreaterThan(450)
    expect(found.distanceMeters).toBeLessThan(550)
  })
})

describe('paging through a neighbourhood', () => {
  test('pages walk the whole circle in order, once each, and say how many there are', async () => {
    database.seed('businesses', [
      ...Array.from({ length: 7 }, (_, index) => factory.business({ slug: `near-${index}`, ...north(200 + index * 300) })),
      factory.business({ slug: 'beyond', ...north(9000) }),
    ])
    const centre = { ...CENTRE, radiusMeters: 5000 }

    const first = await searchBusinessPage({ ...centre, limit: 3 })
    const second = await searchBusinessPage({ ...centre, limit: 3, offset: first.nextOffset! })
    const last = await searchBusinessPage({ ...centre, limit: 3, offset: second.nextOffset! })

    expect(first.total).toBe(7)
    expect(first.nextOffset).toBe(3)
    expect(second.nextOffset).toBe(6)
    expect(last.nextOffset).toBeNull()
    expect([...first.data, ...second.data, ...last.data].map(place => place.slug))
      .toEqual(Array.from({ length: 7 }, (_, index) => `near-${index}`))
  })

  test('a page carries each card\'s text, read for that page alone', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'first', description: 'Wood-fired loaves', address: '1 Main St', ...north(100) }),
      factory.business({ slug: 'second', description: 'Espresso bar', address: '2 Main St', ...north(400) }),
    ])

    const page = await searchBusinessPage({ ...CENTRE, radiusMeters: 5000, limit: 1, offset: 1 })

    expect(page.data.map(place => [place.slug, place.description, place.address])).toEqual([['second', 'Espresso bar', '2 Main St']])
  })

  test('orderable-only leaves out a paused kitchen and a paused market', async () => {
    const [openMarket, pausedMarket] = database.seed('markets', [factory.market({ slug: 'open-mkt' }), factory.market({ slug: 'paused-mkt', orders_paused: 1 })])
    database.seed('businesses', [
      factory.business({ slug: 'taking-orders', name: 'taking-orders', is_partner: 1, market_id: openMarket }),
      factory.business({ slug: 'kitchen-paused', name: 'kitchen-paused', is_partner: 1, market_id: openMarket, orders_paused_until: new Date(Date.now() + 3_600_000).toISOString() }),
      factory.business({ slug: 'pause-over', name: 'pause-over', is_partner: 1, market_id: openMarket, orders_paused_until: '2020-01-01 00:00:00' }),
      factory.business({ slug: 'market-paused', name: 'market-paused', is_partner: 1, market_id: pausedMarket }),
    ])

    const found = await searchBusinesses({ partnersOnly: true, sort: 'name' })

    expect(found.map(place => place.slug)).toEqual(['pause-over', 'taking-orders'])
  })

  test('a paused market leaves discovery as soon as the pause is saved, not when the cache expires', async () => {
    // Outside tests the markets are cached; this is the cache under test.
    const environment = { NODE_ENV: process.env.NODE_ENV, APP_ENV: process.env.APP_ENV }
    process.env.NODE_ENV = 'production'
    process.env.APP_ENV = 'production'
    try {
      invalidateMarketsCache()
      const [market] = database.seed('markets', [factory.market({ slug: 'soon-paused' })])
      database.seed('businesses', [factory.business({ slug: 'in-soon-paused', is_partner: 1, market_id: market })])
      expect((await searchBusinesses({ partnersOnly: true })).map(place => place.slug)).toEqual(['in-soon-paused'])

      database.connection().query('UPDATE markets SET orders_paused = 1 WHERE id = ?').run(market)
      // Cached: the write did not say so.
      expect((await searchBusinesses({ partnersOnly: true })).map(place => place.slug)).toEqual(['in-soon-paused'])
      // What the pause route does after saving it.
      invalidateMarketsCache()
      expect(await searchBusinesses({ partnersOnly: true })).toEqual([])

      // A market opened after the cache was filled is read on first sight.
      const [opened] = database.seed('markets', [factory.market({ slug: 'just-opened', currency: 'eur' })])
      database.seed('businesses', [factory.business({ slug: 'in-just-opened', market_id: opened })])
      expect((await businessBySlug('in-just-opened'))?.currency).toBe('eur')
    }
    finally {
      process.env.NODE_ENV = environment.NODE_ENV
      process.env.APP_ENV = environment.APP_ENV
      invalidateMarketsCache()
    }
  })

  test('a promo filter keeps only places with a live code', async () => {
    const [withCode, expiredCode] = database.seed('businesses', [
      factory.business({ slug: 'with-code' }),
      factory.business({ slug: 'expired-code' }),
      factory.business({ slug: 'no-code' }),
    ])
    database.seed('coupons', [
      { uuid: crypto.randomUUID(), business_id: withCode, code: 'LIVE10', is_active: 1, discount_type: 'percentage', discount_value: 10, end_date: null },
      { uuid: crypto.randomUUID(), business_id: expiredCode, code: 'OLD10', is_active: 1, discount_type: 'percentage', discount_value: 10, end_date: '2020-01-01' },
    ])

    const found = await searchBusinesses({ hasPromo: true })

    expect(found.map(place => place.slug)).toEqual(['with-code'])
  })
})

/*
 * The Discover page filters, counts and pages on the server: what used to be
 * read four hundred places at a time and sifted in the browser. Each filter
 * here is the one the page's chips and rail used to apply, so the answers
 * below are what the page showed before.
 */
describe('the Discover filters', () => {
  test('open now keeps the open and counts what the hours alone held back', async () => {
    // Neither place has hours recorded: "confirmed" open leaves both out,
    // and says so, so the page can offer to show them.
    database.seed('businesses', [factory.business({ slug: 'no-hours-a' }), factory.business({ slug: 'no-hours-b' })])

    const confirmed = await searchBusinessPage({ openNow: 'confirmed' })
    const lenient = await searchBusinessPage({ openNow: true })
    const anyTime = await searchBusinessPage({})

    expect(confirmed.total).toBe(0)
    expect(confirmed.closedCount).toBe(2)
    expect(lenient.total).toBe(2)
    expect(lenient.closedCount).toBe(0)
    expect(anyTime.closedCount).toBe(0)
  })

  test('a service tab shows every place offering it, but not a partner that paused orders', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'listing-pickup', name: 'a', offers_pickup: 1 }),
      factory.business({ slug: 'partner-pickup', name: 'b', offers_pickup: 1, is_partner: 1 }),
      factory.business({ slug: 'paused-pickup', name: 'c', offers_pickup: 1, is_partner: 1, orders_paused_until: new Date(Date.now() + 3_600_000).toISOString() }),
      factory.business({ slug: 'delivery-only', name: 'd', offers_delivery: 1 }),
    ])

    const found = await searchBusinesses({ service: 'pickup', sort: 'name' })

    expect(found.map(place => place.slug)).toEqual(['listing-pickup', 'partner-pickup'])
  })

  test('cuisines match any of them, inside the free text, whatever the case', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'tacos', name: 'a', cuisine: 'Mexican, Tacos' }),
      factory.business({ slug: 'sushi', name: 'b', cuisine: 'Japanese, Sushi' }),
      factory.business({ slug: 'egyptian', name: 'c', cuisine: 'Ägyptisch' }),
      factory.business({ slug: 'burgers', name: 'd', cuisine: 'Burgers' }),
    ])

    const found = await searchBusinesses({ cuisines: ['mexican', 'sushi', 'ägyptisch'], sort: 'name' })

    expect(found.map(place => place.slug)).toEqual(['tacos', 'sushi', 'egyptian'])
  })

  test('a missing price tier reads as the middle one, as its card does', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'cheap', name: 'a', price_tier: 1 }),
      factory.business({ slug: 'unknown', name: 'b', price_tier: null }),
      factory.business({ slug: 'dear', name: 'c', price_tier: 4 }),
    ])

    expect((await searchBusinesses({ maxPriceTier: 2, sort: 'name' })).map(place => place.slug)).toEqual(['cheap', 'unknown'])
    expect((await searchBusinesses({ maxPriceTier: 1 })).map(place => place.slug)).toEqual(['cheap'])
  })

  test('an arrival time is only promised by a place taking orders', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'listing', name: 'a', prep_time_minutes: 5 }),
      factory.business({ slug: 'partner', name: 'b', prep_time_minutes: 5, is_partner: 1 }),
      factory.business({ slug: 'paused', name: 'c', prep_time_minutes: 5, is_partner: 1, orders_paused_until: new Date(Date.now() + 3_600_000).toISOString() }),
    ])

    expect((await searchBusinesses({ maxEtaMinutes: 30 })).map(place => place.slug)).toEqual(['partner'])
  })

  test('a map view replaces the radius and still measures from the centre', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'in-view-far-away', ...north(20_000) }),
      factory.business({ slug: 'near-but-out-of-view', ...north(500) }),
    ])
    const far = north(20_000)
    const bounds = { south: far.latitude - 0.01, north: far.latitude + 0.01, west: far.longitude - 0.01, east: far.longitude + 0.01 }

    const [found, ...rest] = await searchBusinesses({ ...CENTRE, radiusMeters: 2000, bounds })

    expect(rest).toEqual([])
    expect(found?.slug).toBe('in-view-far-away')
    expect(found?.distanceMeters).toBeGreaterThan(19_000)
  })

  test('only the named places, and none for an empty list', async () => {
    database.seed('businesses', [factory.business({ slug: 'kept' }), factory.business({ slug: 'other' })])

    expect((await searchBusinesses({ onlySlugs: ['kept'] })).map(place => place.slug)).toEqual(['kept'])
    expect(await searchBusinesses({ onlySlugs: [] })).toEqual([])
  })

  test('taste matches a favourite cuisine or dietary tag anywhere in the place', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'farm', name: 'a', description: 'Farm fresh eggs every morning' }),
      factory.business({ slug: 'ramen', name: 'Ramen Bar' }),
      factory.business({ slug: 'neither', name: 'c', description: 'Steak' }),
    ])

    const found = await searchBusinesses({ tasteTerms: ['farm_fresh', 'ramen'], sort: 'name' })

    expect(found.map(place => place.slug)).toEqual(['farm', 'ramen'])
  })

  test('map pins carry what a pin and its popup draw, in the search order', async () => {
    database.seed('businesses', [
      factory.business({ slug: 'second', name: 'Second', ...north(900), rating_average: 4.5, rating_count: 12, is_partner: 1 }),
      factory.business({ slug: 'first', name: 'First', ...north(100), price_tier: 3 }),
    ])

    const pins = await searchBusinessPins({ ...CENTRE, radiusMeters: 5000 })

    expect(pins.total).toBe(2)
    expect(pins.data.map(pin => pin.slug)).toEqual(['first', 'second'])
    expect(pins.data[0]).toMatchObject({ name: 'First', priceTier: 3, acceptsOrders: false })
    expect(pins.data[1]).toMatchObject({ rating: 4.5, ratingCount: 12, acceptsOrders: true })
    expect(typeof pins.data[0]?.photo).toBe('string')
    expect(pins.data[0]?.lat).toBeCloseTo(north(100).latitude, 4)
  })
})

describe('the counts behind the Discover filters', () => {
  test('types, cuisines and price tiers over the exact circle, unfiltered', async () => {
    const metres = 900
    database.seed('businesses', [
      factory.business({ type: 'cafe', cuisine: 'Coffee, Breakfast', price_tier: 1, ...north(100) }),
      factory.business({ type: 'cafe', cuisine: 'coffee', price_tier: null, ...north(200) }),
      factory.business({ type: 'bakery', cuisine: 'Breakfast', price_tier: 3, ...north(300) }),
      factory.business({ type: 'bar', cuisine: 'Cocktails', price_tier: 4, ...north(400) }),
      // Inside the box, outside the circle: not counted, as the list leaves it out.
      factory.business({
        type: 'bar',
        cuisine: 'Cocktails',
        latitude: CENTRE.latitude + metres / 111_320,
        longitude: CENTRE.longitude + metres / (111_320 * Math.cos(CENTRE.latitude * Math.PI / 180)),
      }),
      factory.business({ type: 'bar', deleted_at: '2026-01-01 00:00:00', ...north(100) }),
    ])

    const facets = await discoveryFacets({ ...CENTRE, radiusMeters: 1000 })

    expect(facets.total).toBe(4)
    expect(facets.types).toEqual([{ type: 'cafe', count: 2 }, { type: 'bakery', count: 1 }, { type: 'bar', count: 1 }])
    // A cuisine one place names is not offered as a filter.
    expect(facets.cuisines).toEqual([
      { value: 'breakfast', label: 'Breakfast', count: 2 },
      { value: 'coffee', label: 'Coffee', count: 2 },
    ])
    expect(facets.priceTiers).toEqual([{ tier: 1, count: 1 }, { tier: 2, count: 1 }, { tier: 3, count: 1 }, { tier: 4, count: 1 }])
    expect(facets.averagePriceTier).toBe(3)
  })

  test('an empty region has no average', async () => {
    const facets = await discoveryFacets({ ...CENTRE, radiusMeters: 1000 })

    expect(facets.total).toBe(0)
    expect(facets.averagePriceTier).toBeNull()
  })
})

describe('the discovery endpoint', () => {
  function get(query: Record<string, string>) {
    return getBusinesses({ query, headers: new Headers() })
  }

  test('a page says how many there are and what the hours held back, and may be cached', async () => {
    database.seed('businesses', [factory.business({ slug: 'one' }), factory.business({ slug: 'two' })])

    const response = await get({ open_now: 'confirmed', limit: '1' })
    const body = await response.json()

    expect(body).toMatchObject({ total: 0, closedCount: 2, nextOffset: null })
    expect(response.headers.get('Cache-Control')).toContain('public')
  })

  test('pins for a map view', async () => {
    database.seed('businesses', [factory.business({ slug: 'pinned', name: 'Pinned' })])

    const body = await (await get({ view: 'pins' })).json()

    expect(body.total).toBe(1)
    expect(body.data[0]).toMatchObject({ slug: 'pinned', name: 'Pinned' })
    expect(body.data[0].description).toBeUndefined()
  })

  test('the buyer\'s own filters match nothing for a visitor, and are never cached', async () => {
    database.seed('businesses', [factory.business({ slug: 'somewhere' })])

    for (const filter of ['followed', 'taste']) {
      const response = await get({ [filter]: '1' })
      expect((await response.json()).total).toBe(0)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    }
  })
})
