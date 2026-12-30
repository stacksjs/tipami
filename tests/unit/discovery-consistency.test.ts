import { expect, setSystemTime, test } from 'bun:test'
import { searchBusinessPage, searchBusinessPins } from '../../app/Actions/Business/search'
import { businessSearchQueryFrom } from '../../app/Actions/Business/search-params'
import { globalTypeahead } from '../../app/Actions/Social/typeahead'
import { DISCOVERY_SORTS, parseDiscoveryBounds } from '../../app/Shared/discovery-filters'
import { discoverySearchWords, matchesDiscoveryWords, matchesTaste } from '../../app/Shared/discovery-search'
import { discoveryListing } from '../../resources/lib/discovery-listing'
import { deliveryFeeOptions } from '../../resources/lib/discover-filter-options'
import { factory, refreshDatabase } from '../support/database'

const db = refreshDatabase()
const centre = { latitude: 34.0195, longitude: -118.4912 }

test('every term in a synonym group works in both directions', () => {
  for (const group of [['coffee', 'kaffee', 'cafe', 'espresso'], ['bakery', 'backerei', 'baeckerei', 'brot', 'pastry'], ['doner', 'doener', 'kebab', 'kebap']]) {
    for (const word of group) {
      for (const other of group)
        expect(matchesDiscoveryWords(discoverySearchWords(word), other)).toBe(true)
    }
  }
  expect(matchesTaste(['dairy_free'], 'dairy-free')).toBe(true)
  expect(matchesTaste(['gluten-free'], 'gluten_free')).toBe(true)
  expect(matchesTaste(['farm fresh'], 'farm-fresh')).toBe(true)
  expect(matchesTaste([' '], 'thai')).toBe(false)
})

test('bounds and the requested centre preserve zero but never infer it from whitespace', () => {
  expect(parseDiscoveryBounds('0,0,0,0')).toEqual({ south: 0, north: 0, west: 0, east: 0 })
  expect(parseDiscoveryBounds('0,  ,1,1')).toBeNull()
  expect(businessSearchQueryFrom({ lat: ' ', lng: '0' }).latitude).toBeUndefined()
})

test('typeahead folds multiple words, scopes by market and keeps the dish schedule and currency', async () => {
  const [berlin, la] = db.seed('markets', [factory.market({ slug: 'berlin', currency: 'eur', timezone: 'Europe/Berlin' }), factory.market({ slug: 'los-angeles' })])
  const [businessId] = db.seed('businesses', [
    factory.business({ slug: 'west', name: 'Döner', city: 'Berlin', is_partner: 1, market_id: berlin }),
    factory.business({ slug: 'east', name: 'Berlin Kebab', is_partner: 1, market_id: la }),
  ])
  const [itemId] = db.seed('products', [factory.product({ business_id: businessId, name: 'Döner', description: 'spicy', price: 580 })])
  db.seed('menu_availabilities', [{ business_id: businessId, product_id: itemId, windows: '[]' }])
  const header = await globalTypeahead('kebap berlin', { market: 'berlin' })
  expect(header.places.map(entry => entry.slug)).toEqual(['west'])
  const dishes = (await globalTypeahead('spicy doener', { market: 'berlin' })).dishes
  expect(dishes[0]).toMatchObject({ name: 'Döner', priceCents: 580, currency: 'eur', availableAtMenuTime: false })
  const page = await searchBusinessPage({ q: 'spicy doener' })
  expect(page.data[0]?.matchingDishes[0]?.availableAtMenuTime).toBe(false)
})

test('typeahead limits results only after checking all the words on later batches', async () => {
  db.seed('businesses', Array.from({ length: 256 }, (_, i) => factory.business({ slug: 'early-' + i, name: 'Café ' + i })))
  db.seed('businesses', [factory.business({ slug: 'late', name: 'Zest Café', city: 'Montréal' })])
  const matches = await globalTypeahead('coffee montreal', { limit: 1 })
  expect(matches.places.map(place => place.slug)).toEqual(['late'])
})

test('cards and pins filter future and exhausted promotions but keep the last local day before paging', async () => {
  const [market_id] = db.seed('markets', [factory.market({ timezone: 'America/Los_Angeles' })])
  const ids = db.seed('businesses', ['spent', 'future', 'last-day'].map(slug => factory.business({ slug, market_id, is_partner: 1 })))
  const terms = [{ usage_limit: 2, usage_count: 2 }, { start_date: '2026-12-05' }, { end_date: '2026-12-04' }]
  db.seed('coupons', ids.map((business_id, index) => ({
    uuid: crypto.randomUUID(), business_id, code: 'DISC' + index, is_active: 1, discount_type: 'percentage', discount_value: 20, ...terms[index],
  })))
  const filter = { hasPromo: true, limit: 1 }
  setSystemTime(new Date('2026-12-05T06:30:00Z'))
  try {
    for (const result of [await searchBusinessPage(filter), await searchBusinessPins(filter)]) {
      expect(result.total).toBe(1)
      expect(result.data.map(entry => entry.slug)).toEqual(['last-day'])
    }
  }
  finally {
    setSystemTime()
  }
})

test('fee and ETA ceilings include their exact boundaries and cards show the same minutes', async () => {
  db.seed('businesses', [factory.business({ ...centre, is_partner: 1, offers_pickup: 1, offers_delivery: 1, prep_time_minutes: 20 })])
  const pickup = await searchBusinessPage({ ...centre, service: 'pickup', maxEtaMinutes: 20 })
  expect(pickup.data[0]?.estimatedEtaMinutes).toBe(20)
  const pickupCard = discoveryListing(pickup.data[0]!, { code: 'usd', symbol: '$' }, 'en', (_, fallback) => fallback)
  expect(pickupCard).toMatchObject({ eta: '20-35 min', hasDeliveryFee: false })
  const page = await searchBusinessPage({ ...centre, maxEtaMinutes: 26, maxDeliveryFeeCents: 299 })
  const business = page.data[0]!
  expect(business.deliveryFeeCents).toBe(299)
  const listing = discoveryListing(business, { code: 'usd', symbol: '$' }, 'en', (_, fallback) => fallback)
  expect(listing.eta).toBe('26-41 min')
  expect((await searchBusinessPage({ ...centre, maxEtaMinutes: 25 })).total).toBe(0)
  expect((await searchBusinessPage({ maxDeliveryFeeCents: 299 })).total).toBe(0)
  for (const [currencyCode, locale] of [['usd', 'en'], ['eur', 'de']] as const) {
    const options = deliveryFeeOptions({ currencyCode, locale })
    expect(options.slice(1).every(option => option.value >= 299)).toBe(true)
    expect(options[1]?.label).toContain(currencyCode === 'usd' ? '$' : '€')
  }
})

test('published discovery sort choices are exactly the query parser choices', async () => {
  const guide = await Bun.file('docs/features/discovery-and-reviews.md').text()
  const row = guide.split('\n').find(line => line.startsWith('| `sort`'))!
  expect([...row.matchAll(/`([a-z_]+)`/g)].slice(1).map(match => match[1]).sort()).toEqual([...DISCOVERY_SORTS].sort())
})
