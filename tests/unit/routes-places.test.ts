import { describe, expect, setSystemTime, test } from 'bun:test'
import { resolve } from 'node:path'
import { route } from '@stacksjs/router'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen, status as nativeStatus } from '@stacksjs/stx/native/testing'
import { getMarketplaceConfig, invalidateMarketplaceConfigCache, saveMarketplaceConfigOverride } from '../../app/Actions/Config/marketplace'
import { factory } from '../support/database'
import { routeHarness } from '../support/route-harness'

/** Finding places and reading them: the directory, a place, its menu and reviews, and the caching their answers carry. */

const { database, get, post, rescuePickupDate, rescueTestTime, rescueTest, seedShop } = routeHarness()

describe('finding places', () => {
  test('partner onboarding can find existing partners without making them claimable', async () => {
    seedShop()
    expect((await get('/claims/search?q=A%20Shop')).body.data).toEqual([])
    const onboarding = await get('/claims/search?q=A%20Shop&include_partners=1')
    expect(onboarding.status).toBe(200)
    expect(onboarding.body.data).toMatchObject([{ slug: 'a-shop', isPartner: true }])
    const claim = await post('/businesses/a-shop/claim', { name: 'Demo Owner', email: 'owner@example.invalid' })
    expect(claim.status).toBe(422)
    expect(claim.body.message).toContain('already an active Tipami partner')
  })

  test('a place answers with what is published and nothing else', async () => {
    seedShop({ address: '12 Main Street', phone: '+1 310 555 0100', latitude: 34.0086, longitude: -118.4312, printer_host: '10.0.0.9' })
    const { business } = (await get('/businesses/a-shop')).body.data
    expect(business).toMatchObject({ slug: 'a-shop', address: '12 Main Street', phone: '+1 310 555 0100', latitude: 34.0086, approximate_location: false })
    for (const column of ['team_id', 'printer_host', 'printer_port', 'features_json', 'deleted_at', 'uuid'])
      expect(business).not.toHaveProperty(column)
  })

  test('a home cook\'s street, phone and exact position are not in any public answer', async () => {
    seedShop({ type: 'home_kitchen', address: '7 Secret Lane', postal_code: '90066', phone: '+1 310 555 0199', website: 'https://cook.example', latitude: 34.0086, longitude: -118.4312 })
    const place = await get('/businesses/a-shop')
    expect(place.body.data.business).toMatchObject({ address: '', phone: '', website: '', postal_code: null, latitude: 34.01, longitude: -118.43, approximate_location: true })

    const claims = await get('/claims/search?q=A%20Shop&include_partners=1')
    expect(claims.body.data).toMatchObject([{ slug: 'a-shop', address: '', website: '' }])
    // Finding the cook by street would confirm the street.
    expect((await get('/claims/search?q=Secret%20Lane&include_partners=1')).body.data).toEqual([])

    for (const answer of [place, claims]) {
      const text = JSON.stringify(answer.body)
      for (const secret of ['Secret Lane', '555 0199', '34.0086', '118.4312'])
        expect(text).not.toContain(secret)
    }
  })

  test('lists what is there, with a count', async () => {
    seedShop()

    const { status, body } = await get('/businesses')

    expect(status).toBe(200)
    expect(body.count).toBe(1)
    expect(body.data[0].slug).toBe('a-shop')
  })

  test('passes the query string through to the search', async () => {
    // Each of these is a separate parse in the handler, and a filter that
    // silently fails to arrive looks like a search that found nothing.
    seedShop()
    database.seed('businesses', [factory.business({ slug: 'a-cafe', name: 'A Cafe', type: 'cafe' })])

    expect((await get('/businesses?type=cafe')).body.data.map((r: any) => r.slug)).toEqual(['a-cafe'])
    expect((await get('/businesses?q=Shop')).body.data.map((r: any) => r.slug)).toEqual(['a-shop'])
    expect((await get('/businesses?partners_only=1')).body.data.map((r: any) => r.slug)).toEqual(['a-shop'])
    expect((await get('/businesses?limit=1')).body.data.length).toBe(1)
  })

  test('directory pages apply order and availability filters before slicing results', async () => {
    const [pausedMarket] = database.seed('markets', [factory.market({ orders_paused: 1 })])
    database.seed('businesses', [
      factory.business({ name: 'Pickup only', slug: 'pickup-only', is_partner: 1, offers_pickup: 1 }),
      factory.business({ name: 'Paused', slug: 'paused', is_partner: 1, offers_delivery: 1, market_id: pausedMarket }),
      factory.business({ name: 'First delivery', slug: 'first-delivery', is_partner: 1, offers_delivery: 1, rating_average: 5 }),
      factory.business({ name: 'Second delivery', slug: 'second-delivery', is_partner: 1, offers_delivery: 1, rating_average: 4 }),
    ])

    const path = '/businesses?fulfilment=delivery&sort=rating&limit=1'
    expect((await get(path)).body).toMatchObject({ data: [{ slug: 'first-delivery' }], count: 1, total: 2, nextOffset: 1 })
    expect((await get(`${path}&offset=1`)).body).toMatchObject({ data: [{ slug: 'second-delivery' }], count: 1, total: 2, nextOffset: null })
    expect((await get(`${path}&open_now=1`)).body.total).toBe(2)
    expect((await get(`${path}&open_now=confirmed`)).body).toMatchObject({ data: [], total: 0, nextOffset: null })
  })

  rescueTest('Discover offers includes coupons and in-stock rescue bags before pagination', async () => {
    const [pausedMarket] = database.seed('markets', [factory.market({ slug: 'paused-offers-market', orders_paused: 1 })])
    const [couponId, rescueId, bothId, soldOutId, pausedKitchenId, staleRecurringId, pausedMarketId, unpartneredId] = database.seed('businesses', [
      factory.business({ name: 'Coupon Corner', slug: 'coupon-corner', is_partner: 1 }),
      factory.business({ name: 'Rescue Bakery', slug: 'rescue-bakery', is_partner: 1 }),
      factory.business({ name: 'Both Bistro', slug: 'both-bistro', is_partner: 1 }),
      factory.business({ name: 'Sold Out Bakery', slug: 'sold-out-bakery', is_partner: 1 }),
      factory.business({ name: 'Disabled Rescue Kitchen', slug: 'disabled-rescue-kitchen', is_partner: 1, features_json: '{"rescueBagsEnabled":false}' }),
      factory.business({ name: 'Expired Recurring Kitchen', slug: 'expired-recurring-kitchen', is_partner: 1 }),
      factory.business({ name: 'Paused Market Kitchen', slug: 'paused-market-kitchen', is_partner: 1, market_id: pausedMarket }),
      factory.business({ name: 'Unpartnered Kitchen', slug: 'unpartnered-kitchen' }),
      factory.business({ name: 'No Deal Diner', slug: 'no-deal-diner' }),
    ])
    database.seed('coupons', [couponId, bothId].map(businessId => ({
      uuid: crypto.randomUUID(), business_id: businessId, code: `OFFER${businessId}`,
      discount_type: 'percentage', discount_value: 10, is_active: 1,
    })))
    database.seed('surplus_bags', [rescueId, bothId, soldOutId, pausedKitchenId, staleRecurringId, pausedMarketId, unpartneredId].map(businessId => ({
      uuid: crypto.randomUUID(), business_id: businessId, title: 'Evening Bag',
      original_price_cents: 1200, rescue_price_cents: 400, quantity_total: 1,
      quantity_remaining: businessId === soldOutId ? 0 : 1, is_active: 1,
      pickup_start: '17:30', pickup_end: '19:00',
      is_recurring: businessId === staleRecurringId ? 1 : 0,
      published_on: businessId === staleRecurringId ? '2000-01-01' : rescuePickupDate,
    })))

    const firstPage = await get('/businesses?offers_only=1&sort=name&limit=2')
    expect(firstPage.status).toBe(200)
    expect(firstPage.body).toMatchObject({ data: [{ slug: 'both-bistro' }, { slug: 'coupon-corner' }], total: 3, nextOffset: 2 })
    expect((await get('/businesses?offers_only=1&sort=name&limit=2&offset=2')).body)
      .toMatchObject({ data: [{ slug: 'rescue-bakery' }], total: 3, nextOffset: null })
    expect((await get('/businesses?has_promo=1&sort=name')).body.data.map((entry: { slug: string }) => entry.slug))
      .toEqual(['both-bistro', 'coupon-corner'])
    expect((await get('/businesses?rescue_only=1&sort=name')).body.data.map((entry: { slug: string }) => entry.slug))
      .toEqual(['both-bistro', 'rescue-bakery'])
    const unavailable = ['disabled-rescue-kitchen', 'expired-recurring-kitchen', 'paused-market-kitchen', 'unpartnered-kitchen']
    const directory = (await get('/businesses?sort=name')).body.data
    for (const slug of unavailable) {
      expect(directory.find((entry: { slug: string }) => entry.slug === slug)).toMatchObject({ activeSurplusCount: 0 })
      expect((await get(`/businesses/${slug}/surplus?all=1`)).body.data).toEqual([])
    }

    const compiled = await compileNativeBundle({
      screens: { Discover: resolve('resources/native/Discover.stx') },
      initialScreen: 'Discover',
      root: process.cwd(),
      minify: true,
    })
    const origin = 'https://tipami.example.invalid'
    const screen = mountNativeScreen(compiled.code, 'Discover', {
      appURL: origin,
      apiBase: origin,
      params: { offers: '1' },
      async api(path, init) {
        const result = await get(path.replace(/^\/api(?=\/)/, ''), init.headers)
        return nativeStatus(result.status, result.body)
      },
    })
    try {
      const offers = () => screen.byTestID('native-discover-offers')!
      await screen.waitFor(() => screen.texts().includes('Rescue Bakery'), 'the native Offers link loads rescue listings')
      expect(screen.texts()).toContain('Coupon Corner')
      expect(screen.texts()).not.toContain('Sold Out Bakery')
      expect(screen.texts()).not.toContain('No Deal Diner')
      expect(screen.texts()).not.toContain('Disabled Rescue Kitchen')
      screen.press(offers())
      await screen.waitFor(() => screen.texts().includes('No Deal Diner'), 'turning off Offers restores other listings')
      screen.press(offers())
      await screen.waitFor(() => screen.texts().includes('Rescue Bakery') && !screen.texts().includes('No Deal Diner'), 'the native Offers control restores the filtered catalog')
      expect(screen.texts()).not.toContain('No Deal Diner')
    }
    finally {
      screen.unmount()
    }

    for (const time of ['2026-12-05T03:00:00Z', '2026-12-05T17:00:00Z']) {
      setSystemTime(new Date(time))
      expect((await get('/businesses?offers_only=1&sort=name')).body.data)
        .toMatchObject([{ slug: 'both-bistro', activeSurplusCount: 0 }, { slug: 'coupon-corner', activeSurplusCount: 0 }])
      expect((await get('/businesses/rescue-bakery/surplus?all=1')).body.data).toEqual([])
    }
    setSystemTime(rescueTestTime)

    try {
      const { features } = await getMarketplaceConfig()
      await saveMarketplaceConfigOverride({ features: { ...features, rescueBags: false } })
      expect((await get('/businesses?offers_only=1&sort=name')).body.data)
        .toMatchObject([{ slug: 'both-bistro', activeSurplusCount: 0 }, { slug: 'coupon-corner', activeSurplusCount: 0 }])
      expect((await get('/businesses?rescue_only=1')).body.data).toEqual([])
      expect((await get('/surplus')).body.data).toEqual([])
    }
    finally {
      database.connection().query("DELETE FROM marketplace_settings WHERE key = 'marketplace_config'").run()
      invalidateMarketplaceConfigCache()
    }
  }, 30_000)

  test('native Discover loads more and can find a listing beyond the first 200 results', async () => {
    database.seed('businesses', [
      ...Array.from({ length: 201 }, (_, index) => factory.business({
        name: `Local Place ${String(index + 1).padStart(3, '0')}`,
        slug: `local-place-${index + 1}`,
      })),
      factory.business({ name: 'Rose Garden Sushi', slug: 'rose-garden-sushi', latitude: 34.11 }),
      factory.business({ name: 'Wupper Cafe', slug: 'wupper-cafe', latitude: 51.2562, longitude: 7.1508 }),
    ])
    const compiled = await compileNativeBundle({
      screens: { Discover: resolve('resources/native/Discover.stx') },
      initialScreen: 'Discover',
      root: process.cwd(),
      minify: true,
    })
    const origin = 'https://tipami.example.invalid'
    const olderSearchReady = Promise.withResolvers<void>()
    const delayedSearch = Promise.withResolvers<void>()
    let failNextPage = true
    const screen = mountNativeScreen(compiled.code, 'Discover', {
      appURL: origin,
      apiBase: origin,
      viewportWidth: 320,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativedirectoryfixture'
      },
      async api(path, init) {
        if (path.includes('offset=20') && failNextPage) {
          failNextPage = false
          return nativeStatus(503, {})
        }
        const result = await get(path.replace(/^\/api(?=\/)/, ''), init.headers)
        if (path.includes('q=Local')) {
          olderSearchReady.resolve()
          await delayedSearch.promise
        }
        return nativeStatus(result.status, result.body)
      },
    })
    const button = (label: string) => screen.ofType('Pressable').find(node => node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
    try {
      await screen.waitFor(() => screen.texts().includes('Local Place 020'), 'the first directory page loads')
      expect(screen.texts()).toContain('202 places')
      expect(screen.texts()).not.toContain('Local Place 021')
      screen.press(screen.byTestID('native-discover-more')!)
      await screen.waitFor(() => Boolean(button('Try again') && !button('Try again')?.props.disabled), 'a page error offers a retry')
      expect(screen.texts()).toContain('Local Place 001')
      screen.press(screen.byTestID('native-discover-more')!)
      await screen.waitFor(() => screen.texts().includes('Local Place 021'), 'the second directory page appends')
      expect(screen.texts()).toContain('Local Place 001')

      const typeQuery = (query: string) => screen.type(screen.byTestID('native-discover-search')!, query)
      typeQuery('Rose Garden')
      await screen.waitFor(() => screen.texts().includes('Rose Garden Sushi'), 'search finds the listing beyond the old cutoff')
      expect(screen.texts()).toContain('1 place')
      expect(screen.texts()).not.toContain('Local Place 001')

      typeQuery('Local')
      await olderSearchReady.promise
      screen.press(button('Wuppertal')!)
      typeQuery('')
      await screen.waitFor(() => screen.texts().includes('Wupper Cafe'), 'the new market loads')
      delayedSearch.resolve()
      await screen.settle()
      expect(screen.texts()).toContain('Wupper Cafe')
      expect(screen.texts()).not.toContain('Local Place 001')
      expect(screen.mutationErrors).toEqual([])
    }
    finally {
      delayedSearch.resolve()
      screen.unmount()
    }
  }, 30_000)

  test('a nonsense number in the query does not become a filter', async () => {
    // `Number('abc')` is NaN, and a NaN radius passed into the search would
    // exclude everything rather than being ignored.
    seedShop()

    expect((await get('/businesses?lat=abc&lng=abc&radius=abc')).body.count).toBe(1)
  })

  test('one business, by slug', async () => {
    seedShop()

    const { status, body } = await get('/businesses/a-shop')

    expect(status).toBe(200)
    expect(body.data.business.slug).toBe('a-shop')
  })

  test('a business nobody has is a 404, not an empty 200', async () => {
    // A 200 with nothing in it tells a client the request worked and the
    // restaurant has no name.
    const { status } = await get('/businesses/nowhere')

    expect(status).toBe(404)
  })

  test('restaurant details follow the request language and preserve merchant wording', async () => {
    const { businessId, marketId } = seedShop({ price_tier: 2, dining_details_json: JSON.stringify({ dressCode: 'Come as you are' }) })
    database.connection().query("UPDATE markets SET currency = 'eur' WHERE id = ?").run(marketId)
    for (const [language, priceRange, parking, cadence] of [
      ['de', '16 € bis 30 €', 'Öffentlicher Parkplatz', 'Täglich'],
      ['nl', '€ 16 tot € 30', 'Openbare parkeerplaats', 'Dagelijks'],
      ['en', '€16 to €30', 'Public Lot', 'Everyday'],
    ] as const) {
      const { body } = await get('/businesses/a-shop', { 'accept-language': language })
      expect(body.data.diningProfile.dining).toMatchObject({ priceRange, parking, dressCode: 'Come as you are' })
      expect(body.data.diningProfile.reservationOffer.cadenceLabel).toBe(cadence)
    }
    const regional = await get('/businesses/a-shop', { 'accept-language': 'en;q=0.4, de-DE;q=0.9', cookie: 'locale=nl' })
    expect(regional.body.data.diningProfile.allergyPolicy.notice).toBe('Dieses Lokal kann keine Allergiehinweise in der App bearbeiten')
    const custom = { priceRange: 'Menu €42', allergyNotice: 'Bitte anrufen' }
    database.connection().query('UPDATE businesses SET dining_details_json = ? WHERE id = ?').run(JSON.stringify(custom), businessId)
    const { body } = await get('/businesses/a-shop', { 'accept-language': 'nl' })
    expect(body.data.diningProfile.dining.priceRange).toBe(custom.priceRange)
    expect(body.data.diningProfile.allergyPolicy.notice).toBe(custom.allergyNotice)
  })

  test('a menu, by slug', async () => {
    const { businessId } = seedShop()
    const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
    database.seed('products', [factory.product({ name: 'A Dish', business_id: businessId, category_id: categoryId })])

    const { status, body } = await get('/businesses/a-shop/menu')

    expect(status).toBe(200)
    expect(body.data.sections[0].items[0].name).toBe('A Dish')
  })

  test('a menu for a business nobody has is a 404', async () => {
    expect((await get('/businesses/nowhere/menu')).status).toBe(404)
  })
})

describe('the open endpoints stay open', () => {
  test('anyone may read a farm\'s shares', async () => {
    const { businessId } = seedShop({ type: 'farm' })
    database.seed('csa_plans', [factory.csaPlan({ business_id: businessId })])

    const { status, body } = await get('/csa/a-shop/plans')

    expect(status).toBe(200)
    expect(body.data.length).toBe(1)
  })

  test('anyone may read a business\'s reviews', async () => {
    // The reviews come back with the summary beside them rather than as a
    // bare list, so a page can draw the stars without a second request.
    seedShop()

    const { status, body } = await get('/businesses/a-shop/reviews')

    expect(status).toBe(200)
    expect(Array.isArray(body.data.reviews)).toBe(true)
    expect(body.data.stats.count).toBe(0)
    expect(body.data.stats.distribution.length).toBe(5)
  })

  test('a place\'s reviews come a page at a time, sorted and searched by the server', async () => {
    const { businessId } = seedShop()
    const writer = 'reviewpagesreaderfixture1'
    // The reader's own review is the oldest, so it is on the last page.
    await post('/businesses/a-shop/reviews', { rating: 2, authorName: 'Pat Reader', body: 'Slow service but the soup was hot and good.' }, { 'x-visitor': writer })
    const customers = database.seed('customers', Array.from({ length: 22 }, (_, index) => ({
      uuid: crypto.randomUUID(), name: index === 7 ? 'Morgan Diner' : `Guest ${index}`, email: `review-page-${index}@example.invalid`,
      phone: '', total_spent: 0, last_order: '', status: 'Active', avatar: '',
    })))
    database.seed('business_reviews', customers.map((customerId, index) => ({
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, rating: (index % 5) + 1,
      title: index === 3 ? 'Crisp dumplings' : `Visit ${index}`, body: 'An ordinary review of an ordinary lunch here.',
      dishes: '', owner_response: '', helpful_count: index === 11 ? 9 : 0, is_published: 1,
    })))

    const path = '/businesses/a-shop/reviews'
    const first = await get(path, { 'x-visitor': writer })
    expect(first.status).toBe(200)
    expect(first.body.data.reviews).toHaveLength(10)
    expect(first.body.data.pagination).toMatchObject({ current_page: 1, per_page: 10, has_more_pages: true })
    // Their review has no order behind it, so it waits for a moderator: on their pages, not in the count.
    expect(first.body.data.stats.count).toBe(22)
    // Whether the reader has written one does not depend on the page it is on.
    expect(first.body.data.wroteOne).toBe(true)
    expect(first.body.data.reviews.some((review: { mine: boolean }) => review.mine)).toBe(false)

    const last = await get(`${path}?page=3`, { 'x-visitor': writer })
    expect(last.body.data.reviews).toHaveLength(3)
    expect(last.body.data.pagination.has_more_pages).toBe(false)
    expect(last.body.data.reviews.at(-1)).toMatchObject({ mine: true, held: true, authorName: 'Pat Reader' })
    expect((await get(`${path}?page=3`)).body.data.reviews).toHaveLength(2)
    const ids = [first, await get(`${path}?page=2`, { 'x-visitor': writer }), last].flatMap(page => page.body.data.reviews.map((review: { id: number }) => review.id))
    expect(new Set(ids).size).toBe(23)

    expect((await get(`${path}?sort=helpful`)).body.data.reviews[0].helpfulCount).toBe(9)
    expect((await get(`${path}?sort=highest`)).body.data.reviews.slice(0, 4).map((review: { rating: number }) => review.rating)).toEqual([5, 5, 5, 5])
    expect((await get(`${path}?sort=lowest`)).body.data.reviews[0].rating).toBe(1)
    expect((await get(`${path}?q=dumpling`)).body.data.reviews.map((review: { title: string }) => review.title)).toEqual(['Crisp dumplings'])
    expect((await get(`${path}?q=morgan`)).body.data.reviews.map((review: { authorName: string }) => review.authorName)).toEqual(['Morgan Diner'])
    expect((await get(`${path}?q=${encodeURIComponent('100%_')}`)).body.data.reviews).toEqual([])
    expect((await get(`${path}?page=9`)).body.data).toMatchObject({ reviews: [], pagination: { current_page: 9, has_more_pages: false } })
    expect((await get(`${path}?page=nonsense&sort=nonsense`)).body.data.pagination.current_page).toBe(1)
  })

  test('no public route hands out the seeded accounts', async () => {
    // The sign-in page used to list every seeded account beside their shared
    // password, served from here. That is a development convenience, and it
    // now lives in the debug bar, which production never loads. This keeps the
    // public API from growing the endpoint back.
    const { status } = await get('/demo-accounts')

    expect(status).toBe(404)
  })
})

describe('public business catalog cache headers', () => {
  test('revalidates on private caches and varies by Accept-Language', async () => {
    const [marketId] = database.seed('markets', [factory.market({ slug: 'cache-la', currency: 'usd' })])
    database.seed('businesses', [factory.business({ slug: 'cache-bistro', name: 'Cache Bistro', market_id: marketId })])

    const listRes = await route.handleRequest(new Request('http://localhost/businesses?lat=34.0195&lng=-118.4912&radius=120000&limit=20', {
      headers: { 'Accept-Language': 'de' },
    }))
    expect(listRes?.status).toBe(200)
    expect(listRes?.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=30, stale-while-revalidate=60')
    expect(listRes?.headers.get('vary')).toContain('Accept-Language')

    const detailRes = await route.handleRequest(new Request('http://localhost/businesses/cache-bistro', {
      headers: { 'Accept-Language': 'nl' },
    }))
    expect(detailRes?.status).toBe(200)
    expect(detailRes?.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=30, stale-while-revalidate=60')
    expect(detailRes?.headers.get('vary')).toContain('Accept-Language')

    const sheetRes = await route.handleRequest(new Request('http://localhost/orders/999999/native-sheet', {
      method: 'POST',
      headers: { 'x-csrf-token': 'sheetcsrf', 'cookie': 'X-CSRF-Token=sheetcsrf' },
    }))
    expect(sheetRes?.status).toBe(404)
    expect(sheetRes?.headers.get('cache-control')).toBe('private, no-store')
  })
})
