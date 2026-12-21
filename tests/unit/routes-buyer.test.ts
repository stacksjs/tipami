import { describe, expect, spyOn, test } from 'bun:test'
import { resolve } from 'node:path'
import { config } from '@stacksjs/config'
import { route } from '@stacksjs/router'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen, status as nativeStatus } from '@stacksjs/stx/native/testing'
import { invalidateMarketplaceConfigCache } from '../../app/Actions/Config/marketplace'
import { assertDatabaseCount, assertDatabaseHas, factory } from '../support/database'
import { createNativeApi, nativeMoney } from '../../resources/functions/native-api'
import { nativeCheckout } from '../../resources/lib/native-checkout'
import { routeHarness } from '../support/route-harness'

/** A buyer's account through the router: order history, rescue reservations, saved places, delivery addresses and reviews, and what stays private to them. */

const { database, get, post, rescuePickupDate, rescueTest, seedShop, shopWithADish, signIn, read } = routeHarness()

describe('buyers over HTTP', () => {
  test.each(['available', 'not committed yet', 'unavailable', 'kitchen paused'] as const)('German native checkout handles an interrupted or rejected placement: %s', async (lookup) => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { productId } = shopWithADish({ team_id: teamId })
    const token = await signIn(['customer'])
    const origin = 'https://tipami.example.invalid'
    const credentials: Record<string, string> = { 'tipami.visitor': 'nativecheckoutbuyer1' }
    const host = {
      secureStorage: {
        get: (key: string) => credentials[key] ?? null,
        set: (key: string, value: string) => { credentials[key] = value },
      },
    }
    const api = createNativeApi(host, origin)
    await api.saveToken(token)
    await nativeCheckout(api, host, 'a-shop').saveBasket([{
      productId, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'A Dish', labels: [], unitCents: 1000,
    }])
    const compiled = await compileNativeBundle({
      screens: { Checkout: resolve('resources/native/Checkout.stx') },
      initialScreen: 'Checkout',
      root: process.cwd(),
      minify: true,
    })
    let quotedTotal: number | undefined
    let placed: { orderId: number, trackingToken: string } | undefined
    const placements: { key: string, status: number }[] = []
    let receiptLookups = 0
    const mount = () => mountNativeScreen(compiled.code, 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      snapshots: { 'tipami-language': 'de' },
      secureStorage: credentials,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return host.secureStorage.get(String(args[0]))
        if (module === 'SecureStorage' && method === 'set')
          host.secureStorage.set(String(args[0]), String(args[1]))
        if (module === 'Crypto' && method === 'randomUUID')
          return crypto.randomUUID()
      },
      async api(path, init) {
        if (path.startsWith('/api/checkout/attempts/') && ++receiptLookups === 1 && (lookup === 'unavailable' || lookup === 'not committed yet'))
          return nativeStatus(lookup === 'unavailable' ? 503 : 404, {})
        const result = await route.handleRequest(new Request(`http://localhost${path.replace(/^\/api(?=\/)/, '')}`, {
          method: init.method, body: init.body, headers: init.headers,
        }))
        if (path === '/api/csrf')
          return nativeStatus(result.status, null, Object.fromEntries(result.headers))
        const body = await result.json()
        if (path === '/api/orders/quote' && result.ok)
          quotedTotal = body.data.totalCents
        if (path === '/api/orders' && init.method === 'POST') {
          placements.push({ key: JSON.parse(String(init.body)).placementKey, status: result.status })
          if (lookup === 'kitchen paused') {
            if (result.ok)
              placed = body.data
            return nativeStatus(result.status, body)
          }
          expect(result.status).toBe(201)
          placed = body.data
          throw new Error('Connection closed before checkout received its receipt')
        }
        return nativeStatus(result.status, body)
      },
    })
    let screen = mount()
    const button = (label: string) => screen.ofType('Pressable').find(node => !node.props.disabled && node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
    try {
      await screen.waitFor(() => screen.texts().includes('A Shop') && Boolean(button('Gesamtbetrag prüfen')), 'German pickup checkout loads', 4_000)
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotedTotal !== undefined && Boolean(button('Bestellung aufgeben'))
        && screen.texts().includes(`Gesamt · ${nativeMoney(quotedTotal, '$', 'de')}`), 'pickup quote retains the market currency', 4_000)
      const merchant = lookup === 'kitchen paused'
        ? { authorization: `Bearer ${await signIn(['merchant'], 'paused-kitchen@example.invalid')}` }
        : null
      if (merchant) {
        const user = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get('paused-kitchen@example.invalid')!
        database.seed('team_members', [{ team_id: teamId, user_id: user.id, role: 'owner', status: 'active' }])
        expect((await post('/merchant/a-shop/busy-mode', { pauseMinutes: 30 }, merchant)).status).toBe(200)
      }
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-place-confirm')), 'the order waits for a last look')
      screen.press(screen.byTestID('native-place-confirm')!)
      if (merchant) {
        await screen.waitFor(() => placements[0]?.status === 409 && !screen.byTestID('native-check-submitted-order')
          && screen.texts().includes('A Shop nimmt vorübergehend keine neuen Bestellungen an.')
          && Boolean(button('Gesamtbetrag prüfen')),
          'a definitive pause reopens the basket for review', 4_000)
        expect(await nativeCheckout(api, host, 'a-shop').read()).toMatchObject({
          placement: null, attempt: null, basket: [{ productId, quantity: 1 }],
        })
        assertDatabaseCount('orders', 0)
        assertDatabaseCount('order_idempotency', 0)
        expect((await post('/merchant/a-shop/busy-mode', { pauseMinutes: 0 }, merchant)).status).toBe(200)
        quotedTotal = undefined
        screen.press(screen.byTestID('native-quote-order')!)
        await screen.waitFor(() => quotedTotal !== undefined && Boolean(button('Bestellung aufgeben'))
          && screen.texts().includes(`Gesamt · ${nativeMoney(quotedTotal, '$', 'de')}`), 'fresh review after the kitchen resumes', 4_000)
        screen.press(screen.byTestID('native-place-order')!)
        await screen.waitFor(() => screen.byTestID('native-place-review')?.style.display !== 'none'
          && Boolean(screen.byTestID('native-place-confirm')), 'the new review awaits confirmation')
        screen.press(screen.byTestID('native-place-confirm')!)
      }
      if (lookup === 'unavailable') {
        await screen.waitFor(() => Boolean(placed && button('Bestellung prüfen')), 'receipt recovery after lost reply', 4_000)
        const unconfirmed = 'Wir konnten deine Bestellung noch nicht bestätigen. Prüfe den Status, bevor du erneut bestellst.'
        expect(screen.texts()).toContain(unconfirmed)
        expect(screen.texts()).not.toContain('Diese Bestellung konnte nicht aufgegeben werden.')
        screen.unmount()
        screen = mount()
        await screen.waitFor(() => Boolean(button('Bestellung prüfen')), 'reopened checkout has a recoverable receipt', 4_000)
        expect(screen.texts()).toContain(unconfirmed)
        screen.press(button('Bestellung prüfen')!)
      }
      await screen.waitFor(() => Boolean(placed && screen.byTestID('native-checkout-track-order') && screen.texts().includes('Bestellung verfolgen')),
        'the server confirms the original order and offers tracking', 10_000)
      expect(screen.requests).toContain(`GET /api/checkout/attempts/${placements.at(-1)!.key}`)
      await screen.settle()
      expect(placements.map(attempt => attempt.status)).toEqual(merchant ? [409, 201] : [201])
      if (merchant)
        expect(placements[0]?.key).not.toBe(placements[1]?.key)
      expect(receiptLookups).toBe(merchant || lookup === 'available' ? 1 : 2)
      const restored = await nativeCheckout(api, host, 'a-shop').read()
      expect(restored).toMatchObject({
        placement: null,
        basket: [],
        attempt: { placementKey: placements.at(-1)!.key, orderId: placed!.orderId, trackingToken: placed!.trackingToken },
      })
      expect(restored).not.toHaveProperty('receipt')
      expect((await get(`/orders/track/${placed!.trackingToken}`)).status).toBe(200)
      assertDatabaseCount('orders', 1)
      assertDatabaseCount('order_idempotency', 1)
      expect(screen.mutationErrors).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('buyer history includes signed-in and linked guest orders across devices', async () => {
    const { productId } = shopWithADish()
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const guest = { 'x-visitor': 'guestfromfirstbrowser1234' }
    const otherDevice = { 'x-visitor': 'guestfromotherbrowser1234' }
    const placementKey = crypto.randomUUID()
    const guestOrder = await post('/orders', { ...order, placementKey }, guest)
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const stranger = { authorization: `Bearer ${await signIn()}` }

    expect(guestOrder.status).toBe(201)
    expect((await get('/orders/mine', guest)).body.data.map((entry: { id: number }) => entry.id)).toEqual([guestOrder.body.data.orderId])
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await post('/account/link', {}, { ...guest, ...stranger })).body.data.linked).toBe(false)
    expect((await get('/orders/mine', guest)).body.data).toEqual([])
    expect(await get(`/orders/attempts/${placementKey}`, guest)).toMatchObject({ status: 404 })
    expect(await get(`/orders/attempts/${placementKey}`, buyer)).toEqual({ status: 200, body: guestOrder.body })
    expect(await post('/orders', { ...order, placementKey }, buyer)).toEqual({ status: 200, body: guestOrder.body })

    const accountOrder = await post('/orders', order, { ...otherDevice, ...buyer })
    expect(accountOrder.status).toBe(201)
    expect((await get('/orders/mine', buyer)).body.data.map((entry: { id: number }) => entry.id))
      .toEqual([accountOrder.body.data.orderId, guestOrder.body.data.orderId])
    expect((await get('/orders/mine', { ...guest, ...stranger })).body.data).toEqual([])
    expect((await get('/orders/mine', otherDevice)).body.data).toEqual([])
  })

  rescueTest('buyer history recovers an owned rescue pickup even when the bag sells out', async () => {
    const { businessId } = shopWithADish()
    const [bagId] = database.seed('surplus_bags', [{ uuid: crypto.randomUUID(), business_id: businessId, title: 'Evening Bread Bag',
      original_price_cents: 1200, rescue_price_cents: 400, quantity_total: 1, quantity_remaining: 1,
      pickup_start: '17:30', pickup_end: '19:00', published_on: rescuePickupDate }])
    const guest = { 'x-visitor': 'rescueorderguest1234567' }
    const stranger = { 'x-visitor': 'rescueorderstranger1234567' }
    const reserved = await post(`/surplus/${bagId}/reserve`, { quantity: 1 }, guest)
    expect(reserved.status).toBe(201)
    const receipt = reserved.body.data.reservation
    database.connection().query('DELETE FROM surplus_reservation_details WHERE reservation_id = ?').run(receipt.id)
    const history = await get('/orders/mine', guest)
    expect(history.body).toMatchObject({ data: [], surplusReservations: [{
      pickupCode: receipt.pickupCode, title: 'Evening Bread Bag', quantity: 1, totalCents: 400, pickupStart: '17:30', pickupEnd: '19:00',
    }] })
    expect((await get('/orders/mine', stranger)).body.surplusReservations).toEqual([])
    expect((await get('/surplus')).body.data).toEqual([])

    const buyer = { authorization: `Bearer ${await signIn()}` }
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await get('/orders/mine', buyer)).body.surplusReservations).toEqual([{ ...receipt, pickupDate: null }])
    expect((await get('/orders/mine', guest)).body.surplusReservations).toEqual([])
  })

  rescueTest('a rescue reservation retry keeps the original receipt and consumes stock once', async () => {
    const { businessId } = shopWithADish()
    const [marketId] = database.seed('markets', [factory.market({ slug: 'rescue-market', currency: 'eur' })])
    database.connection().query('UPDATE businesses SET market_id = ? WHERE id = ?').run(marketId, businessId)
    const [bagId] = database.seed('surplus_bags', [{
      uuid: crypto.randomUUID(), business_id: businessId, title: 'Evening Bread Bag',
      original_price_cents: 1200, rescue_price_cents: 400, quantity_total: 1, quantity_remaining: 1,
      pickup_start: '17:30', pickup_end: '19:00', published_on: rescuePickupDate,
    }])
    const guest = { 'x-visitor': 'rescueretryguest1234567' }
    const stranger = { 'x-visitor': 'rescueretrystranger1234567' }
    const path = `/surplus/${bagId}/reserve`
    const attempt = { quantity: 1, attemptKey: crypto.randomUUID() }
    expect((await post(path, { ...attempt, attemptKey: null }, guest)).status).toBe(422)
    const submissions = await Promise.all([post(path, attempt, guest), post(path, attempt, guest)])
    const [replay, first] = submissions.sort((a, b) => a.status - b.status)
    expect(submissions.map(res => res.status)).toEqual([200, 201])
    expect(replay.body).toEqual(first.body)
    const receipt = first.body.data.reservation
    expect(receipt).toMatchObject({ totalCents: 400, currency: 'eur', pickupStart: '17:30', pickupEnd: '19:00' })

    database.connection().query("UPDATE surplus_bags SET rescue_price_cents = 600, pickup_start = '18:00', pickup_end = '20:00', is_active = 0 WHERE id = ?").run(bagId)
    database.connection().query("UPDATE markets SET currency = 'usd' WHERE id = ?").run(marketId)
    expect(await post(path, attempt, guest)).toEqual({ status: 200, body: first.body })
    expect(await post(path, { ...attempt, quantity: 2 }, guest)).toMatchObject({ status: 409, body: { message: 'This reservation attempt could not be reused.' } })
    expect(await post(path, attempt, stranger)).toMatchObject({ status: 409, body: { message: 'This reservation attempt could not be reused.' } })
    expect((await get('/orders/mine', stranger)).body.surplusReservations).toEqual([])
    expect((await get('/orders/mine', guest)).body.surplusReservations).toEqual([receipt])

    const buyer = { authorization: `Bearer ${await signIn()}` }
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect(await post(path, attempt, buyer)).toEqual({ status: 200, body: first.body })
    expect((await get('/orders/mine', buyer)).body.surplusReservations).toEqual([receipt])
    expect(database.connection().query('SELECT quantity_remaining FROM surplus_bags WHERE id = ?').get(bagId))
      .toEqual({ quantity_remaining: 0 })

    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    try {
      expect((await post('/admin/marketplace-config', { features: { rescueBags: false } }, admin)).status).toBe(200)
      expect(await post(path, attempt, buyer)).toEqual({ status: 200, body: first.body })
      expect((await post(path, { ...attempt, attemptKey: crypto.randomUUID() }, buyer)).status).toBe(403)
    }
    finally {
      database.connection().query("DELETE FROM marketplace_settings WHERE key = 'marketplace_config'").run()
      invalidateMarketplaceConfigCache()
    }
  })

  rescueTest('only the assigned kitchen can verify and collect a rescue bag once', async () => {
    const [teamId, otherTeamId] = database.seed('teams', [
      { name: 'Rescue Team', uuid: crypto.randomUUID() },
      { name: 'Other Team', uuid: crypto.randomUUID() },
    ])
    const { businessId } = shopWithADish({ team_id: teamId })
    seedShop({ slug: 'other-shop', team_id: otherTeamId })
    const [bagId] = database.seed('surplus_bags', [{
      uuid: crypto.randomUUID(), business_id: businessId, title: 'Rescue Box',
      original_price_cents: 1200, rescue_price_cents: 400, quantity_total: 1, quantity_remaining: 1,
      pickup_start: '17:30', pickup_end: '19:00', published_on: rescuePickupDate,
    }])
    const guest = { 'x-visitor': 'rescuecollectguest123456' }
    const [staff, other, customer] = await Promise.all([
      signIn(['kitchen'], 'rescue-kitchen@example.invalid'),
      signIn(['kitchen'], 'rescue-other@example.invalid'),
      signIn(['customer'], 'rescue-customer@example.invalid'),
    ])
    const member = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?')
    database.seed('team_members', [
      { team_id: teamId, user_id: member.get('rescue-kitchen@example.invalid')!.id, role: 'member', status: 'active' },
      { team_id: otherTeamId, user_id: member.get('rescue-other@example.invalid')!.id, role: 'member', status: 'active' },
      { team_id: teamId, user_id: member.get('rescue-customer@example.invalid')!.id, role: 'member', status: 'active' },
    ])
    const auth = (token: string) => ({ authorization: `Bearer ${token}` })
    const { reservation } = (await post(`/surplus/${bagId}/reserve`, { quantity: 1 }, guest)).body.data
    const code = { pickupCode: reservation.pickupCode.toLowerCase() }
    const verify = '/merchant/a-shop/surplus/pickups/verify'
    const collect = '/merchant/a-shop/surplus/pickups/collect'
    expect((await post(verify, code)).status).toBe(401)
    expect((await post(verify, code, auth(customer))).status).toBe(403)
    expect((await post(verify, code, auth(other))).status).toBe(403)
    expect((await post('/merchant/other-shop/surplus/pickups/verify', code, auth(other))).status).toBe(404)
    expect((await post('/merchant/other-shop/surplus/pickups/collect', { ...code, reservationId: reservation.id }, auth(other))).status).toBe(404)
    const verified = await post(verify, code, auth(staff))
    expect(verified).toEqual({ status: 200, body: { data: {
      id: reservation.id, title: 'Rescue Box', quantity: 1, totalCents: 400, currency: 'usd',
      pickupStart: '17:30', pickupEnd: '19:00', pickupDate: reservation.pickupDate, collectedAt: null,
    } } })
    expect(await post(collect, { ...code, reservationId: reservation.id + 1 }, auth(staff)))
      .toMatchObject({ status: 404, body: { code: 'pickup_not_found', message: expect.any(String) } })
    expect((await get('/orders/mine', guest)).body.surplusReservations[0].collectedAt).toBeNull()
    database.connection().query('DELETE FROM surplus_reservation_details WHERE reservation_id = ?').run(reservation.id)
    const collectBody = { ...code, reservationId: reservation.id }
    const collected = await Promise.all([post(collect, collectBody, auth(staff)), post(collect, collectBody, auth(staff))])
    expect(collected.map(res => res.status)).toEqual([200, 200])
    expect(collected[0].body.data.collectedAt).toBeString()
    expect(collected[1]).toEqual(collected[0])
    expect(database.connection().query('SELECT collected_by_user_id FROM surplus_reservation_details WHERE reservation_id = ?').get(reservation.id))
      .toEqual({ collected_by_user_id: member.get('rescue-kitchen@example.invalid')!.id })
    expect((await post(verify, code, auth(staff))).body).toEqual(collected[0].body)
    expect((await get('/orders/mine', guest)).body.surplusReservations[0])
      .toMatchObject({ pickupCode: reservation.pickupCode, collectedAt: collected[0].body.data.collectedAt })

    database.connection().query('UPDATE surplus_bags SET quantity_remaining = 1 WHERE id = ?').run(bagId)
    const next = (await post(`/surplus/${bagId}/reserve`, { quantity: 1 }, guest)).body.data.reservation
    const scanner = '/merchant/a-shop/surplus/reservations/redeem'
    const scanned = await post(scanner, { pickupCode: next.pickupCode }, auth(staff))
    expect(scanned.status).toBe(200)
    expect(database.connection().query('SELECT collected_at, collected_by_user_id FROM surplus_reservation_details WHERE reservation_id = ?').get(next.id))
      .toEqual({ collected_at: scanned.body.data.collectedAt, collected_by_user_id: member.get('rescue-kitchen@example.invalid')!.id })
    const afterScan = await post(collect, { pickupCode: next.pickupCode, reservationId: next.id }, auth(staff))
    expect(afterScan.body.data.collectedAt).toBe(scanned.body.data.collectedAt)
    expect((await post(scanner, { pickupCode: next.pickupCode }, auth(staff))).status).toBe(409)
  })

  test('public directory and private saved lists preserve each listing’s market currency and price tier', async () => {
    const [euroMarket, dollarMarket] = database.seed('markets', [
      factory.market({ slug: 'menu-eur', currency: 'eur' }),
      factory.market({ slug: 'menu-usd', currency: 'usd' }),
    ])
    database.seed('businesses', [
      factory.business({ name: 'Euro Kitchen', slug: 'euro-kitchen', market_id: euroMarket, price_tier: 3 }),
      factory.business({ name: 'Dollar Kitchen', slug: 'dollar-kitchen', market_id: dollarMarket, price_tier: 1 }),
    ])
    const german = { 'accept-language': 'de', 'x-visitor': 'menucurrencyfixtureguest' }
    const expected = [
      { slug: 'dollar-kitchen', currency: 'usd', priceTier: 1 },
      { slug: 'euro-kitchen', currency: 'eur', priceTier: 3 },
    ]
    expect((await get('/businesses?sort=name', german)).body.data).toMatchObject(expected)
    for (const { slug } of [...expected].reverse())
      expect((await post(`/businesses/${slug}/save`, { saved: true }, german)).status).toBe(200)
    const list = await route.handleRequest(new Request('http://localhost/saved', { headers: german }))
    expect(list?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(list)).body.data).toMatchObject(expected)
    expect((await get('/saved', { 'x-visitor': 'anothercurrencyfixtureguest' })).body.data).toEqual([])
  })

  test('saved places follow an account and merging guest lists does not duplicate them', async () => {
    seedShop()
    const guest = { 'x-visitor': 'guestfavoritesbrowser1234' }
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const other = { authorization: `Bearer ${await signIn()}` }
    const favorite = '/businesses/a-shop/save'

    expect((await post(favorite, { saved: true }, guest)).body.data.saved).toBe(true)
    expect((await post(favorite, { saved: true }, buyer)).body.data.saved).toBe(true)
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)

    const saved = await get('/saved', buyer)
    expect(saved.body.data.map((place: { slug: string }) => place.slug)).toEqual(['a-shop'])
    expect((await get('/account', buyer)).body.data.carries.saved).toBe(1)
    expect((await get('/saved', guest)).body.data).toEqual([])
    expect((await get('/saved', { ...guest, ...other })).body.data).toEqual([])

    expect((await post(favorite, { saved: false }, buyer)).body.data.saved).toBe(false)
    expect((await post(favorite, { saved: false }, buyer)).body.data.saved).toBe(false)
    expect((await get('/saved', buyer)).body.data).toEqual([])
  })

  test('a registry point is buyer-bound and survives saving and signing in on another browser', async () => {
    const { productId } = shopWithADish({
      offers_delivery: 1, delivery_radius_meters: 8000, latitude: 34.0195, longitude: -118.4912,
    })
    database.connection().exec("UPDATE markets SET slug = 'los-angeles'")
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const anotherBuyer = { authorization: `Bearer ${await signIn()}` }
    const originalBrowser = { ...buyer, 'x-visitor': 'deliveryaddressbrowser1234' }
    const freshBrowser = { ...buyer, 'x-visitor': 'freshaddressbrowser5678' }
    const originalKey = config.app.key
    config.app.key ||= 'test-key-for-delivery-address-confirmation'
    const registry = spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
      features: [{
        attributes: {
          FullName: '7th St', NumberSuffix: '1453', ZipCode: '90401', PostComm1: 'Santa Monica',
        },
        geometry: { x: -118.490813, y: 34.017782 },
      }],
    }))

    try {
      const confirmation = await post('/addresses/confirm', {
        businessSlug: 'a-shop', line: '1453 7th Street', city: 'Santa Monica', postalCode: '90401',
      }, originalBrowser)
      expect(confirmation.status).toBe(200)
      const { confirmationToken } = confirmation.body.data
      const order = { businessSlug: 'a-shop', fulfilment: 'delivery', lines: [{ productId, quantity: 1 }] }
      const point = { ...order, deliveryAddressToken: confirmationToken }
      expect((await post('/orders/quote', point, anotherBuyer)).body.code).toBe('address_unconfirmed')
      expect((await post('/orders/quote', {
        ...point, deliveryAddressToken: `X${confirmationToken.slice(1)}`,
      }, buyer)).body.code).toBe('address_unconfirmed')
      const quote = await post('/orders/quote', point, buyer)
      expect(quote.status).toBe(200)

      const saved = await post('/addresses', { confirmationToken, label: 'Delivery test' }, originalBrowser)
      expect(saved.status).toBe(201)
      expect((await get('/addresses', freshBrowser)).body.data[0]).toMatchObject({
        id: saved.body.data.id, verifiedMarket: 'los-angeles', latitude: 34.017782, longitude: -118.490813,
      })
      const deliveryAddressId = saved.body.data.id
      expect((await post('/orders', { ...order, deliveryAddressId }, anotherBuyer)).body.code).toBe('address_unconfirmed')
      const placed = await post('/orders', {
        ...order, deliveryAddressId, deliveryAddress: 'Different Street', deliveryLatitude: 0, deliveryLongitude: 90,
      }, freshBrowser)
      expect(placed.status).toBe(201)
      expect(placed.body.data.pricing).toEqual(quote.body.data)
      assertDatabaseHas('orders', {
        id: placed.body.data.orderId, delivery_address: '1453 7th St, Santa Monica, 90401',
        delivery_latitude: 34.017782, delivery_longitude: -118.490813,
      })
      expect(registry).toHaveBeenCalledTimes(1)
    }
    finally {
      registry.mockRestore()
      config.app.key = originalKey
    }
  })

  test('Ventura rooftop addresses use the same verified location for food orders and farm shares', async () => {
    const { productId, businessId } = shopWithADish({
      type: 'farm', offers_delivery: 1, delivery_radius_meters: 8000, latitude: 34.28, longitude: -118.87,
    })
    database.connection().exec("UPDATE markets SET slug = 'los-angeles'")
    const [planId] = database.seed('csa_plans', [factory.csaPlan({
      business_id: businessId, offers_delivery: 1,
    })])
    const buyer = { 'x-visitor': 'venturaorderbuyer1234567' }
    const originalKey = config.app.key
    config.app.key ||= 'test-key-for-ventura-address-confirmation'
    const registry = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      expect(String(input)).toStartWith('https://rpgis.isd.lacounty.gov/')
      return Response.json({ features: [] })
    })

    try {
      const confirm = (line: string, city: string, postalCode: string) =>
        post('/addresses/confirm', { businessSlug: 'a-shop', line, city, postalCode }, buyer)
      const near = await confirm('699 Moorpark Ave.', 'moorpark', '93021')
      const far = await confirm('401 S Ventura St', 'Ojai', '93023')
      expect(near.status).toBe(200)
      expect(near.body.data.latitude).toBeCloseTo(34.286323, 4)
      expect(near.body.data.longitude).toBeCloseTo(-118.882636, 4)
      expect(far.status).toBe(200)
      expect(registry).not.toHaveBeenCalled()
      expect((await confirm('323 Science Drive', 'Moorpark', '93021')).status).toBe(422)
      expect((await confirm('699 Moorpark Ave', 'Ojai', '93021')).status).toBe(422)

      const base = { businessSlug: 'a-shop', fulfilment: 'delivery', lines: [{ productId, quantity: 1 }] }
      const quote = await post('/orders/quote', { ...base, deliveryAddressToken: near.body.data.confirmationToken }, buyer)
      expect(quote.status).toBe(200)
      const order = await post('/orders', { ...base, deliveryAddressToken: near.body.data.confirmationToken }, buyer)
      expect(order.status).toBe(201)
      const subscription = await post('/csa/join', {
        planId, fulfilment: 'delivery', deliveryAddressToken: near.body.data.confirmationToken,
      }, buyer)
      expect(subscription.status).toBe(201)
      const deliveredTo = {
        delivery_address: '699 Moorpark Avenue, Moorpark, 93021',
        delivery_latitude: near.body.data.latitude,
        delivery_longitude: near.body.data.longitude,
      }
      assertDatabaseHas('orders', { id: order.body.data.orderId, ...deliveredTo })
      assertDatabaseHas('csa_subscriptions', { id: subscription.body.data.subscriptionId, ...deliveredTo })
      expect((await post('/orders/quote', { ...base, deliveryAddressToken: far.body.data.confirmationToken }, buyer)).body.code)
        .toBe('address_outside_delivery')
      expect((await post('/csa/join', {
        planId, fulfilment: 'delivery', deliveryAddressToken: far.body.data.confirmationToken,
      }, buyer)).status).toBe(422)
      assertDatabaseCount('orders', 1)
      assertDatabaseCount('csa_subscriptions', 1)
    }
    finally {
      registry.mockRestore()
      config.app.key = originalKey
    }
  })

  test('delivery addresses follow the buyer and stay private after linking a browser', async () => {
    const guest = { 'x-visitor': 'guestaddressesbrowser1234' }
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const other = { authorization: `Bearer ${await signIn()}` }

    const first = await post('/addresses', {
      label: 'First', line: '100 Demo Street', latitude: 34.0195, longitude: -118.4912,
    }, guest)
    expect(first.status).toBe(201)
    expect((await get('/addresses', guest)).body.data[0]).toMatchObject({ line: '100 Demo Street', isDefault: true, latitude: null, longitude: null })
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await get('/addresses', guest)).body.data).toEqual([])
    expect((await get('/addresses', { ...guest, ...other })).body.data).toEqual([])

    const second = await post('/addresses', { label: 'Second', line: '200 Demo Street' }, buyer)
    expect(second.status).toBe(201)
    expect((await get('/addresses', buyer)).body.data.map((address: { isDefault: boolean }) => address.isDefault)).toEqual([true, false])

    const removeFirst = `/addresses/${first.body.data.id}/remove`
    expect((await post(removeFirst, {}, guest)).status).toBe(404)
    expect((await post(removeFirst, {}, other)).status).toBe(404)
    expect((await post(removeFirst, {}, buyer)).status).toBe(200)

    const next = await post('/addresses', { line: '300 Demo Street' }, buyer)
    expect(next.status).toBe(201)
    expect((await get('/addresses', buyer)).body.data[0]).toMatchObject({ line: '200 Demo Street', isDefault: true })

    const newGuest = await post('/addresses', { line: '400 Demo Street' }, guest)
    expect(newGuest.status).toBe(201)
    expect((await get('/addresses', guest)).body.data).toHaveLength(1)
    expect((await get('/addresses', buyer)).body.data).toHaveLength(2)
  })

  test('a browser linked before credential retirement starts a new guest profile', async () => {
    const token = 'legacylinkedbrowser123456'
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const { body } = await get('/account', buyer)
    const [legacyCustomer] = database.seed('customers', [{
      uuid: crypto.randomUUID(),
      name: 'Previous guest',
      email: `visitor-${token}@demo.tipami.invalid`,
      user_id: body.data.user.id,
      avatar: '',
    }])
    database.seed('addresses', [{
      line: '100 Legacy Avenue', customer_id: legacyCustomer, is_default: 1, latitude: 34.0195, longitude: -118.4912,
    }])

    const guest = { 'x-visitor': token }
    expect((await get('/addresses', guest)).body.data).toEqual([])
    expect((await post('/addresses', { line: '200 Guest Avenue' }, guest)).status).toBe(201)
    expect((await get('/addresses', guest)).body.data[0]).toMatchObject({ line: '200 Guest Avenue' })
    expect((await get('/addresses', buyer)).body.data[0])
      .toMatchObject({ line: '100 Legacy Avenue', verifiedMarket: null, latitude: null, longitude: null })
  })

  test('a farm membership stays accessible to the account after its guest credential is retired', async () => {
    const { businessId } = seedShop({ type: 'farm' })
    const [planId] = database.seed('csa_plans', [{
      name: 'Weekly share',
      business_id: businessId,
      price_cents: 2500,
      is_active: 1,
    }])
    const guest = { 'x-visitor': 'guestcsamemberbrowser1234' }
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const membership = await post('/csa/join', { planId, name: 'A buyer' }, guest)

    expect(membership.status).toBe(201)
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await get('/csa/mine', guest)).body.data).toEqual([])
    expect((await get('/csa/mine', buyer)).body.data[0]).toMatchObject({ planName: 'Weekly share', status: 'active' })
    expect((await post('/csa/join', { planId }, buyer)).status).toBe(422)

    const action = `/csa/${membership.body.data.subscriptionId}/pause`
    expect((await post(action, { until: '2040-12-18' }, guest)).status).toBe(422)
    expect((await post(action, { until: '2040-12-18' }, buyer)).body.data.status).toBe('paused')
  })

  test('a completed account order verifies a review on another device', async () => {
    const { productId } = shopWithADish()
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const order = await post('/orders', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 1 }],
    }, buyer)

    expect(order.status).toBe(201)
    database.connection().query("UPDATE orders SET status = 'DELIVERED' WHERE id = ?").run(order.body.data.orderId)

    const path = '/businesses/a-shop/reviews'
    const review = { rating: 5, authorName: 'A User', body: 'My pickup order was ready and the food was fresh.' }
    const posted = await post(path, review, { 'x-visitor': 'guestfromotherbrowser1234', ...buyer })

    expect(posted.body.data).toMatchObject({ verified: true })
    expect((await get(path, buyer)).body.data.reviews[0]).toMatchObject({ verified: true, mine: true })
    expect((await get(path)).body.data.reviews[0]).toMatchObject({ verified: true, mine: false })
    expect((await post(path, review, buyer)).status).toBe(422)
  })

  test('a review with no delivered order here waits for a moderator, seen only by its author', async () => {
    const { businessId, productId } = shopWithADish()
    const author = { 'x-visitor': 'heldreviewauthorfixture1' }
    const path = '/businesses/a-shop/reviews'
    const review = { rating: 1, authorName: 'Sam Rival', title: 'Awful', body: 'Never went, but I hear it is terrible here.' }

    // An order that is ready but not yet collected does not prove the visit.
    const placed = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }, author)
    database.connection().query("UPDATE orders SET status = 'SHIPPED' WHERE id = ?").run(placed.body.data.orderId)

    expect((await post(path, review, author)).body.data).toMatchObject({ verified: false, held: true })
    assertDatabaseHas('business_reviews', { business_id: businessId, is_published: 0, order_id: null })
    assertDatabaseHas('businesses', { id: businessId, rating_count: 0 })
    const reviewId = Number(database.connection().query('SELECT id FROM business_reviews WHERE business_id = ?').get(businessId)!.id)

    const seen = await get(path, author)
    expect(seen.body.data).toMatchObject({ wroteOne: true, stats: { count: 0 }, reviews: [{ id: reviewId, held: true, mine: true }] })
    const stranger = await get(path)
    expect(stranger.body.data.reviews).toEqual([])
    expect(stranger.body.data.stats.count).toBe(0)
    // Nobody can vote a review up before anybody can read it.
    expect((await post(`/reviews/${reviewId}/helpful`, {}, { 'x-visitor': 'heldreviewvoterfixture01' })).status).toBe(422)

    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    expect((await get('/admin/review-holds')).status).toBe(401)
    expect((await get('/admin/review-holds', merchant)).status).toBe(403)
    expect((await post(`/admin/review-holds/${reviewId}/decide`, { decision: 'publish' }, merchant)).status).toBe(403)
    expect((await get('/admin/review-holds', operator)).body.data).toMatchObject([{ id: reviewId, businessName: 'A Shop', rating: 1, title: 'Awful' }])
    expect((await get('/admin/marketplace-overview', operator)).body.data.reviewFlags).toBe(1)
    expect((await post(`/admin/review-holds/${reviewId}/decide`, { decision: 'invalid' }, operator)).status).toBe(422)

    expect((await post(`/admin/review-holds/${reviewId}/decide`, { decision: 'reject' }, operator)).body.data.status).toBe('rejected')
    assertDatabaseHas('business_reviews', { id: reviewId, is_published: 0, held_at: null })
    expect((await get(path, author)).body.data.reviews).toEqual([])
    expect((await post(`/admin/review-holds/${reviewId}/decide`, { decision: 'publish' }, operator)).status).toBe(422)
    expect((await get('/admin/review-holds', operator)).body.data).toEqual([])
  })

  test('a held review is published once a moderator approves it, or its author rates a delivered order', async () => {
    const { businessId } = seedShop()
    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const path = '/businesses/a-shop/reviews'
    const first = await post(path, { rating: 4, authorName: 'First Guest', body: 'Lovely bread and a warm welcome at the counter.' }, { 'x-visitor': 'heldreviewapprovefixture1' })
    expect(first.body.data.held).toBe(true)

    expect((await post(`/admin/review-holds/${first.body.data.reviewId}/decide`, { decision: 'publish' }, operator)).body.data.status).toBe('published')
    assertDatabaseHas('businesses', { id: businessId, rating_average: 4, rating_count: 1 })
    expect((await get(path)).body.data.reviews).toMatchObject([{ id: first.body.data.reviewId, held: false, verified: false }])

    // Writing is paced per address: a browser token costs nothing to mint.
    for (let index = 0; index < 9; index++)
      await post(path, { rating: 5, authorName: 'Sock Puppet', body: 'Best place in town, everybody should go.' }, { 'x-visitor': `heldreviewflood${String(index).padStart(10, '0')}` })
    expect((await post(path, { rating: 5, authorName: 'Sock Puppet', body: 'Best place in town, everybody should go.' }, { 'x-visitor': 'heldreviewflood9999999999' })).status).toBe(429)
    assertDatabaseHas('businesses', { id: businessId, rating_count: 1 })
  })
})
