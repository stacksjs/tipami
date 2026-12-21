import { describe, expect, setSystemTime, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { resetRateLimiters, route } from '@stacksjs/router'
import { localTime } from '../../app/Actions/Business/hours'
import { assertDatabaseCount, assertDatabaseHas } from '../support/database'
import { recoveredBuyerOrder } from '../acceptance/support/demo-kitchen'
import { routeHarness } from '../support/route-harness'

/** Quoting, placing and following an order through the router. */

const { database, get, CSRF, post, testAt, shopWithADish, read } = routeHarness()

describe('placing an order over HTTP', () => {
  test('the public payment notice identifies sandbox checkout without exposing either key', async () => {
    const stripe = config.payment.stripe
    try {
      config.payment.stripe = { ...stripe, secretKey: '', publishableKey: '' }
      expect(await get('/payment/notice')).toMatchObject({
        status: 200, body: { data: { configured: false, sandbox: false } },
      })
      config.payment.stripe = { ...stripe, secretKey: 'sk_test_noticefixture', publishableKey: 'pk_test_noticefixture' }
      const notice = await get('/payment/notice')
      expect(notice).toEqual({
        status: 200, body: { data: { configured: true, sandbox: true, message: expect.any(String) } },
      })
      expect(notice.body.data.message.length).toBeGreaterThan(0)
      expect(notice.body.data.message).not.toContain('noticefixture')
    }
    finally {
      config.payment.stripe = stripe
    }
  })

  test('only the buyer sees a reorder shortcut once a pickup is complete', async () => {
    const { productId } = shopWithADish()
    const buyer = { 'x-visitor': 'reorderoriginalbuyer1234' }
    const path = '/orders/reorder-shortcuts'
    const placed = await post('/orders', {
      businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 2 }],
    }, buyer)
    expect(placed.status).toBe(201)
    expect(await get(path, buyer)).toEqual({ status: 200, body: { data: [] } })

    const orderId = placed.body.data.orderId
    database.connection().query("UPDATE orders SET status = 'DELIVERED' WHERE id = ?").run(orderId)
    const shortcuts = await get(path, buyer)
    expect(shortcuts.status).toBe(200)
    expect(shortcuts.body.data).toEqual([expect.objectContaining({
      orderId, businessSlug: 'a-shop', itemSummary: expect.stringMatching(/^2x /),
    })])
    expect(await get(path, { 'x-visitor': 'reorderdifferentbuyer1234' })).toEqual({ status: 200, body: { data: [] } })
  })

  test('guessing promo codes is paced, while quoting with a real code or none is not', async () => {
    const { businessId, productId } = shopWithADish()
    database.seed('coupons', [{ uuid: crypto.randomUUID(), business_id: businessId, code: 'REALCODE', status: 'Active', is_active: 1,
      discount_type: 'percentage', discount_value: 10, usage_count: 0 }])
    const browser = { 'x-visitor': 'promoguessingbrowser1234' }
    const quote = (promoCode?: string, headers = browser) => post('/orders/quote', {
      businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }], ...(promoCode ? { promoCode } : {}),
    }, headers)

    try {
      for (let guess = 0; guess < 9; guess++)
        expect((await quote(`GUESS${guess}`)).status).toBe(422)
      for (let again = 0; again < 5; again++)
        expect((await quote('REALCODE')).status).toBe(200)
      expect((await quote('GUESS9')).status).toBe(422)

      const paced = await quote('REALCODE')
      expect(paced.status).toBe(429)
      expect(paced.body).toMatchObject({ code: 'promo_invalid', message: expect.stringMatching(/Too many codes/) })
      expect((await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }], promoCode: 'REALCODE' }, browser)).status).toBe(429)
      expect((await quote()).status).toBe(200)
      expect((await quote('REALCODE', { 'x-visitor': 'promohonestbrowser123456' })).status).toBe(200)
    }
    finally {
      resetRateLimiters()
    }
  })

  test('a quote prices it without writing anything', async () => {
    // The difference between quoting and ordering is the whole point of
    // having two endpoints: a quote that placed an order would charge people
    // for opening a basket.
    const { productId } = shopWithADish()

    const { status, body } = await post('/orders/quote', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 2 }],
    })

    expect(status).toBe(200)
    expect(body.data.subtotalCents).toBe(2000)

    const orders = database.connection().query<{ n: number }, []>('SELECT COUNT(*) n FROM orders').get()

    expect(orders!.n).toBe(0)
  })

  test('an ineligible wallet selection is private and cannot place an order', async () => {
    const { productId } = shopWithADish()
    const draft = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }], walletCreditCents: 500 }
    const buyer = { 'x-visitor': 'guestwithoutwalletcredit' }
    const quote = await route.handleRequest(new Request('http://localhost/orders/quote', {
      method: 'POST',
      headers: { ...buyer, 'content-type': 'application/json', 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}` },
      body: JSON.stringify(draft),
    }))

    expect(quote?.headers.get('cache-control')).toBe('private, no-store')
    expect(await read(quote)).toMatchObject({ status: 422, body: { code: 'wallet_credit_amount' } })
    const originalStripe = config.payment.stripe
    config.payment.stripe = { ...originalStripe, secretKey: 'sk_test_walletfixture', publishableKey: 'pk_test_walletfixture' }
    try {
      const price = await post('/orders/quote', { ...draft, walletCreditCents: 0 }, buyer)
      expect(await post('/orders', {
        ...draft, placementKey: crypto.randomUUID(), expectedTotalCents: price.body.data.totalCents,
      }, buyer)).toMatchObject({ status: 422, body: { code: 'wallet_credit_amount' } })
    }
    finally {
      config.payment.stripe = originalStripe
    }
    assertDatabaseCount('orders', 0)
    assertDatabaseCount('order_wallet_allocations', 0)
  })

  test('concurrent wallet-only checkouts spend the balance once and recover the winning order without opening Stripe', async () => {
    const { businessId, productId } = shopWithADish()
    const buyer = { 'x-visitor': 'walletcheckoutbuyer1234567' }
    const [customerId] = database.seed('customers', [{
      name: 'Buyer', email: `visitor-${buyer['x-visitor']}@demo.tipami.invalid`, avatar: '',
    }])
    const stripe = config.payment.stripe
    config.payment.stripe = { ...stripe, secretKey: 'sk_test_walletfixture', publishableKey: 'pk_test_walletfixture' }
    try {
      const draft = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
      const quote = await post('/orders/quote', draft, buyer)
      const total = quote.body.data.totalCents
      const [creditId] = database.seed('store_credits', [{
        uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId, currency: 'usd', amount_cents: total,
      }])
      const reviewed = { ...draft, expectedTotalCents: total, walletCreditCents: total }
      const keys = [crypto.randomUUID(), crypto.randomUUID()]
      const placements = await Promise.all(keys.map(placementKey => post('/orders', { ...reviewed, placementKey }, buyer)))
      const winner = placements.findIndex(placement => placement.status === 201)
      const placed = placements[winner]
      const placementKey = keys[winner]
      expect(placements.filter(placement => placement.status === 201)).toHaveLength(1)
      expect(placements[1 - winner]).toMatchObject({ status: 422, body: { code: 'wallet_credit_amount' } })
      expect(placed).toMatchObject({ status: 201, body: { data: {
        pricing: { walletCreditAppliedCents: total, cashDueCents: 0, totalCents: total },
      } } })
      const { orderId } = placed.body.data
      expect(await post('/orders', { ...reviewed, placementKey }, buyer)).toEqual({ status: 200, body: placed.body })
      expect(await get(`/orders/attempts/${placementKey}`, buyer)).toEqual({ status: 200, body: placed.body })
      expect((await get(`/orders/attempts/${keys[1 - winner]}`, buyer)).status).toBe(404)
      expect((await get(`/orders/attempts/${placementKey}`, { 'x-visitor': 'differentwalletshopper123' })).status).toBe(404)
      expect(await post(`/payment/${orderId}/native`, {}, buyer)).toMatchObject({ status: 200, body: { data: { state: 'complete' } } })
      assertDatabaseHas('order_wallet_allocations', { order_id: orderId, store_credit_id: creditId, amount_cents: total })
      const allocation = database.connection().query<{ captured_at: number }, [number]>('SELECT captured_at FROM order_wallet_allocations WHERE order_id = ?').get(orderId)
      expect(allocation?.captured_at).toBeGreaterThan(0)
      assertDatabaseCount('orders', 1)
      assertDatabaseCount('order_wallet_allocations', 1)
      assertDatabaseCount('payments', 0)
      assertDatabaseCount('jobs', 0)
    }
    finally {
      config.payment.stripe = stripe
    }
  })

  test('requires a fresh review when the order total changes before placement', async () => {
    const { productId } = shopWithADish()
    const buyer = { 'x-visitor': 'quotedtotalguest1234567' }
    const draft = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const quote = await post('/orders/quote', draft, buyer)
    const expectedTotalCents = quote.body.data.totalCents

    database.connection().query('UPDATE products SET price = 1200 WHERE id = ?').run(productId)
    const placementKey = crypto.randomUUID()
    expect(await post('/orders', { ...draft, placementKey, expectedTotalCents }, buyer))
      .toMatchObject({ status: 422, body: { code: 'order_total_changed' } })
    assertDatabaseCount('orders', 0)
    assertDatabaseCount('order_idempotency', 0)
    assertDatabaseCount('ledger_entries', 0)

    const current = await post('/orders/quote', draft, buyer)
    const reviewed = { ...draft, placementKey, expectedTotalCents: current.body.data.totalCents }
    const placed = await post('/orders', reviewed, buyer)
    expect(placed.status).toBe(201)
    expect(placed.body.data.pricing.totalCents).toBe(reviewed.expectedTotalCents)
    expect(await post('/orders', reviewed, buyer)).toEqual({ status: 200, body: placed.body })
    expect(await post('/orders', { ...reviewed, expectedTotalCents }, buyer))
      .toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })
    assertDatabaseCount('orders', 1)
  })

  test('concurrent placement and retries after closing recover one private, original receipt', async () => {
    const { businessId, productId } = shopWithADish()
    const owner = { 'x-visitor': 'placementowner123456789' }
    const stranger = { 'x-visitor': 'placementother123456789' }
    const placementKey = crypto.randomUUID()
    const request = { placementKey, businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const results = await Promise.all([post('/orders', request, owner), post('/orders', request, owner)])
    expect(results.map(result => result.status).sort()).toEqual([200, 201])
    const receipt = results[0]!.body.data
    expect(results[1]!.body.data).toEqual(receipt)
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('order_items', 1)
    assertDatabaseCount('order_idempotency', 1)
    const countLedger = () => database.connection().query<{ n: number }, []>('SELECT count(*) AS n FROM ledger_entries').get()!.n
    const ledgerEntries = countLedger()
    expect(ledgerEntries).toBeGreaterThan(0)

    database.seed('business_hours', [{ uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 0, opens_at: 0, closes_at: 0, is_closed: 1 }])
    database.connection().query('UPDATE products SET price = 4000 WHERE id = ?').run(productId)
    expect(await post('/orders/quote', request, owner)).toMatchObject({ status: 422, body: { code: 'order_closed' } })
    expect(await post('/orders', request, owner)).toEqual({ status: 200, body: { data: receipt } })
    expect(await get(`/orders/attempts/${placementKey}`, owner)).toEqual({ status: 200, body: { data: receipt } })
    expect(await get(`/orders/attempts/${placementKey}`, stranger)).toMatchObject({ status: 404 })
    expect(await post('/orders', request, stranger)).toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })
    expect(await post('/orders', { ...request, lines: [{ productId, quantity: 2 }] }, owner)).toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })
    expect(await post('/orders', { ...request, placementKey: 'invalid' }, owner)).toMatchObject({ status: 422 })
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('order_items', 1)
    expect(countLedger()).toBe(ledgerEntries)

    database.connection().query('DELETE FROM business_hours WHERE business_id = ?').run(businessId)
    const next = await post('/orders', { ...request, placementKey: crypto.randomUUID() }, owner)
    expect(next.status).toBe(201)
    expect(next.body.data.orderId).not.toBe(receipt.orderId)
    expect(next.body.data.pricing.subtotalCents).toBe(4000)
    assertDatabaseCount('orders', 2)
  })

  test('a checkout attempt answers where checkout stands, for its own buyer only', async () => {
    const { businessId, productId } = shopWithADish()
    const owner = { 'x-visitor': 'attemptresourceowner1234' }
    const stranger = { 'x-visitor': 'attemptresourcestranger1' }
    const placementKey = crypto.randomUUID()
    const request = { placementKey, businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }

    // Never sent: the same 404 a stranger gets.
    expect(await get(`/checkout/attempts/${placementKey}`, owner)).toMatchObject({ status: 404, body: { code: 'attempt_not_found' } })
    expect((await get('/checkout/attempts/not-a-key', owner)).status).toBe(404)

    // Refused: failed, with the reason, and nothing placed.
    database.seed('business_hours', Array.from({ length: 7 }, (_, day) => ({ uuid: crypto.randomUUID(), business_id: businessId, day_of_week: day, opens_at: 0, closes_at: 0, is_closed: 1 })))
    expect(await post('/orders', request, owner)).toMatchObject({ status: 422, body: { code: 'order_closed' } })
    expect(await get(`/checkout/attempts/${placementKey}`, owner)).toMatchObject({
      status: 200, body: { data: { state: 'failed', receipt: null, failure: { code: 'order_closed', message: expect.any(String) } } },
    })
    expect((await get(`/checkout/attempts/${placementKey}`, stranger)).status).toBe(404)
    expect((await get(`/orders/attempts/${placementKey}`, owner)).status).toBe(404)
    assertDatabaseCount('orders', 0)

    // The same key, corrected and sent again, places the order once.
    database.connection().query('DELETE FROM business_hours WHERE business_id = ?').run(businessId)
    const corrected = { ...request, lines: [{ productId, quantity: 2 }] }
    const placed = await post('/orders', corrected, owner)
    expect(placed.status).toBe(201)
    const attempt = await get(`/checkout/attempts/${placementKey}`, owner)
    expect(attempt).toEqual({ status: 200, body: { data: { state: 'succeeded', receipt: placed.body.data, failure: null } } })
    expect(recoveredBuyerOrder(attempt.body.data)).toEqual(placed.body.data)
    expect(recoveredBuyerOrder({ ...attempt.body.data, state: 'payment_processing' })).toBeNull()
    expect(recoveredBuyerOrder({ state: 'created', receipt: null, failure: null })).toBeNull()
    expect(await get(`/orders/attempts/${placementKey}`, owner)).toEqual({ status: 200, body: placed.body })
    expect((await get(`/checkout/attempts/${placementKey}`, stranger)).status).toBe(404)
    expect(await post('/orders', request, owner)).toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })
    expect(await post('/orders', corrected, stranger)).toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('checkout_attempts', 1)
    assertDatabaseHas('checkout_attempts', { status: 'placed', order_id: placed.body.data.orderId })
    // Only a hash of the key is kept.
    expect(database.connection().query<{ n: number }, [string]>('SELECT count(*) AS n FROM checkout_attempts WHERE key_hash LIKE ?').get(`%${placementKey}%`)!.n).toBe(0)
  })

  test('an attempt the server stopped answering for reads as created, then as interrupted', async () => {
    const { productId } = shopWithADish()
    const owner = { 'x-visitor': 'attemptinterruptedowner1' }
    const placementKey = crypto.randomUUID()
    const request = { placementKey, businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const start = new Date('2026-12-01T12:00:00Z')
    const { beginCheckoutAttempt, STALE_AFTER_MS } = await import('../../app/Actions/Order/checkout-attempt')
    const { placementFingerprint } = await import('../../app/Actions/Order/placement-attempt')
    const { customerForVisitor } = await import('../../app/Actions/Visitor/identity')
    const buyer = { visitorToken: owner['x-visitor'], userId: null }
    const customerId = (await customerForVisitor(buyer.visitorToken))!
    const fingerprint = placementFingerprint({ ...request, ...buyer } as never)

    setSystemTime(start)
    try {
      expect(await beginCheckoutAttempt(placementKey, buyer, customerId, fingerprint, start.getTime())).toBe('started')
      expect(await get(`/checkout/attempts/${placementKey}`, owner)).toMatchObject({ status: 200, body: { data: { state: 'created', receipt: null } } })
      // Still in flight for another basket: refused rather than overwritten.
      expect(await post('/orders', { ...request, lines: [{ productId, quantity: 3 }] }, owner)).toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })

      setSystemTime(new Date(start.getTime() + STALE_AFTER_MS + 1_000))
      expect(await get(`/checkout/attempts/${placementKey}`, owner)).toMatchObject({
        status: 200, body: { data: { state: 'failed', failure: { code: 'attempt_interrupted' } } },
      })
      const placed = await post('/orders', request, owner)
      expect(placed.status).toBe(201)
      expect(await get(`/checkout/attempts/${placementKey}`, owner)).toMatchObject({ status: 200, body: { data: { state: 'succeeded', receipt: placed.body.data } } })
    }
    finally {
      setSystemTime()
    }
  })

  // A Monday morning in Berlin: closed today, open on Wednesday.
  testAt(new Date('2026-12-14T09:00:00Z'), 'offers a market-local future pickup while closed, with the same time on the receipt', async () => {
    const { businessId, productId } = shopWithADish()
    const timeZone = 'Europe/Berlin'
    const { dayOfWeek } = localTime(new Date(), timeZone)
    database.connection().query('UPDATE markets SET timezone = ?, currency = ? WHERE id = (SELECT market_id FROM businesses WHERE id = ?)').run(timeZone, 'eur', businessId)
    database.seed('business_hours', [
      { uuid: crypto.randomUUID(), business_id: businessId, day_of_week: dayOfWeek, opens_at: 0, closes_at: 0, is_closed: 1 },
      { uuid: crypto.randomUUID(), business_id: businessId, day_of_week: (dayOfWeek + 2) % 7, opens_at: 660, closes_at: 720, is_closed: 0 },
    ])
    const headers = { 'x-visitor': 'buyerorderschedule00123' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const listing = await get('/businesses/a-shop')
    const schedule = await get('/businesses/a-shop/order-times')
    expect(listing.body.data.status.state).toBe('closed')
    expect(schedule.body.data).toMatchObject({ state: 'closed', timeZone })
    const scheduledFor = String(schedule.body.data.days[0].slots[0])
    expect(localTime(new Date(scheduledFor), timeZone).minuteOfDay).toBe(660)

    for (const path of ['/orders/quote', '/orders']) {
      expect(await post(path, order, headers)).toMatchObject({ status: 422, body: { code: 'order_closed' } })
      for (const staleTime of [false, '2025-01-01T12:00:00.000Z', '2026-02-31T12:00:00.000Z']) {
        expect(await post(path, { ...order, scheduledFor: staleTime }, headers))
          .toMatchObject({ status: 422, body: { code: 'order_time_unavailable' } })
      }
    }
    assertDatabaseCount('orders', 0)

    const quote = await post('/orders/quote', { ...order, scheduledFor }, headers)
    const placed = await post('/orders', { ...order, scheduledFor }, headers)
    expect(quote.status).toBe(200)
    expect(placed).toMatchObject({ status: 201, body: { data: { scheduledFor, timeZone, pricing: quote.body.data } } })
    expect((await get(`/orders/track/${placed.body.data.trackingToken}`)).body.data).toMatchObject({ scheduledFor, timeZone })
    expect((await get('/orders/mine', headers)).body.data[0]).toMatchObject({ scheduledFor, timeZone })
    assertDatabaseHas('orders', { id: placed.body.data.orderId, scheduled_for: scheduledFor })
  })

  test('quote and placement charge the complete option selection across groups', async () => {
    const { productId } = shopWithADish({}, { price: 1000 })
    const [extras, sides] = database.seed('modifier_groups', [
      { name: 'Extras', product_id: productId, min_selections: 0, max_selections: 50, allows_quantity: 1 },
      { name: 'Sides', product_id: productId, min_selections: 0, max_selections: 1 },
    ])
    const [extra, side] = database.seed('modifiers', [
      { name: 'Sprinkles', price_delta_cents: 10, is_available: 1, modifier_group_id: extras },
      { name: 'Fruit', price_delta_cents: 250, is_available: 1, modifier_group_id: sides },
    ])
    const modifierIds = [...Array(50).fill(extra), side]
    const draft = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 2, modifierIds }] }
    const quote = await post('/orders/quote', draft)
    const placed = await post('/orders', draft)
    expect(quote.status).toBe(200)
    expect(placed.status).toBe(201)
    expect(quote.body.data.subtotalCents).toBe(3500)
    expect(placed.body.data.pricing).toEqual(quote.body.data)
    assertDatabaseHas('order_item_modifiers', { modifier_id: extra, quantity: 50 })
    assertDatabaseHas('order_item_modifiers', { modifier_id: side, quantity: 1 })
  })

  test('quote and placement refuse malformed option IDs instead of ordering a plain dish', async () => {
    const { productId } = shopWithADish()
    for (const modifierIds of [['invalid'], [true], [0], '1', [1.5]]) {
      const draft = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1, modifierIds }] }
      for (const path of ['/orders/quote', '/orders'])
        expect(await post(path, draft)).toMatchObject({ status: 422, body: { code: 'option_invalid' } })
    }
    assertDatabaseCount('orders', 0)
  })

  test('quote and placement refuse the same out-of-range quantity', async () => {
    const { productId } = shopWithADish()
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 51 }],
    }

    const quote = await post('/orders/quote', order)
    const placed = await post('/orders', order)

    expect(quote.status).toBe(422)
    expect(placed.status).toBe(422)
    expect(quote.body).toMatchObject({ code: 'line_quantity' })
    expect(placed.body).toMatchObject({ code: 'line_quantity' })

    const most = { ...order, lines: [{ productId, quantity: 50 }] }
    const mostQuote = await post('/orders/quote', most)
    const mostPlaced = await post('/orders', most)
    expect(mostPlaced.status).toBe(201)
    expect(mostQuote.body.data).toEqual(mostPlaced.body.data.pricing)
    expect(mostQuote.body.data.subtotalCents).toBe(50_000)
  })

  test('quote rejects a dish the kitchen marked unavailable', async () => {
    const { productId } = shopWithADish({}, { is_available: 0 })
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 1 }],
    }

    const quote = await post('/orders/quote', order)
    const placed = await post('/orders', order)

    expect(quote.status).toBe(422)
    expect(quote.body.message).toBe('A Dish is not available right now.')
    expect(placed.body.message).toBe(quote.body.message)
  })

  test('delivery needs a confirmed address at both checkout steps', async () => {
    const { productId } = shopWithADish({ offers_delivery: 1 })
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'delivery',
      deliveryAddress: '100 Unverified Street',
      deliveryLatitude: 34.0195,
      deliveryLongitude: -118.4912,
      lines: [{ productId, quantity: 1 }],
    }

    const quote = await post('/orders/quote', order)
    const placed = await post('/orders', order)

    expect(quote.status).toBe(422)
    expect(quote.body.code).toBe('address_unconfirmed')
    expect(placed.body.message).toBe(quote.body.message)
  })

  test('quote rejects a fulfilment mode the kitchen does not offer', async () => {
    const { productId } = shopWithADish({ offers_delivery: 0 })
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'delivery',
      lines: [{ productId, quantity: 1 }],
    }

    const quote = await post('/orders/quote', order)
    const placed = await post('/orders', order)

    expect(quote.status).toBe(422)
    expect(quote.body.message).toBe('A Shop does not offer delivery.')
    expect(placed.body.message).toBe(quote.body.message)
  })

  test('a returned diner sees the closed bill without joining a new party', async () => {
    const { businessId } = shopWithADish({ offers_dine_in: 1 })
    const code = crypto.randomUUID().replaceAll('-', '')
    const [tableId] = database.seed('tables', [
      { uuid: crypto.randomUUID(), business_id: businessId, label: '3', seats: 2, qr_token: code, is_active: 1 },
    ])
    const reference = crypto.randomUUID()
    const [tabId] = database.seed('tabs', [{
      uuid: reference, business_id: businessId, table_id: tableId, status: 'closed', total_cents: 1200, paid_cents: 1200,
    }])
    database.seed('dine_tab_shares', [{ tab_id: tabId, share_number: 1, amount_cents: 1200, currency: 'eur', paid_at: Date.now() }])
    const path = `/table-sessions/${code}`
    const read = () => get(`${path}?bill=${reference}`)
    const result = await read()
    expect(result.status).toBe(200)
    expect(result.body.data.bill).toMatchObject({ tabId, reference, paidCents: 1200, totalCents: 1200 })
    assertDatabaseCount('tabs', 1)
    const next = await get(path)
    expect(next.body.data.tab.id).not.toBe(tabId)
    expect((await read()).body.data.tab.id).toBe(tabId)
    assertDatabaseCount('tabs', 2)
  })

  test('Carts resumes only the open table belonging to this diner and restaurant', async () => {
    const { businessId } = shopWithADish({ offers_dine_in: 1 })
    const code = crypto.randomUUID().replaceAll('-', '')
    database.seed('tables', [
      { uuid: crypto.randomUUID(), business_id: businessId, label: '7', seats: 3, qr_token: code, is_active: 1 },
    ])
    const { body } = await get(`/table-sessions/${code}`)
    const id = body.data.tab.id
    const secret = body.data.joinSecret
    const headers = { cookie: `tipami_tab=${id}.${secret}` }
    const url = `/carts/hydrate?slugs=a-shop&tabs=${id}`
    expect((await get(url, { cookie: 'tipami_tab=%xx' })).body.table).toBeNull()
    expect((await get(url)).body.table).toBeNull()
    expect((await get(url, { 'x-tab-secret': crypto.randomUUID() })).body.table).toBeNull()
    expect((await get(`/carts/hydrate?slugs=elsewhere&tabs=${id}`, headers)).body.table).toBeNull()
    expect((await get(`/carts/hydrate?slugs=a-shop&tabs=${id + 1}`, headers)).body.table).toBeNull()
    const result = await get(url, headers)
    expect(result.body.table).toEqual({ id, slug: 'a-shop', code })
    expect(JSON.stringify(result.body)).not.toContain(secret)
    database.connection().query("UPDATE tabs SET status = 'closed' WHERE id = ?").run(id)
    expect((await get(url, headers)).body.table).toBeNull()
    assertDatabaseCount('tabs', 1)
  })

  test('a scanned table only takes rounds from its own code', async () => {
    const { businessId, productId } = shopWithADish({ offers_dine_in: 1 })
    database.seed('business_hours', [{ uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 0, opens_at: 0, closes_at: 0, is_closed: 1 }])
    const code = crypto.randomUUID().replaceAll('-', '')
    const otherCode = crypto.randomUUID().replaceAll('-', '')
    const [tableId] = database.seed('tables', [
      { uuid: crypto.randomUUID(), business_id: businessId, label: '7', seats: 3, qr_token: code, is_active: 1 },
      { uuid: crypto.randomUUID(), business_id: businessId, label: '8', seats: 2, qr_token: otherCode, is_active: 1 },
    ])

    expect((await get(`/table-sessions/${code}?bill=`)).status).toBe(404)
    expect((await get(`/table-sessions/${code}?bill=${crypto.randomUUID()}`)).status).toBe(404)
    assertDatabaseCount('tabs', 0)
    const scan = await get(`/table-sessions/${code}`)
    expect(scan.status).toBe(200)
    const tabId = scan.body.data.tab.id
    const party = { 'x-tab-secret': String(scan.body.data.joinSecret) }
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'dine_in',
      lines: [{ productId, quantity: 1 }],
      tabId,
    }

    expect((await post('/orders/quote', { ...order, tableCode: otherCode }, party)).status).toBe(422)
    // The printed code alone is not the tab: a photo of it cannot order on it.
    expect((await post('/orders/quote', { ...order, tableCode: code })).status).toBe(422)
    expect((await post('/orders', { ...order, tableCode: code })).status).toBe(422)
    expect((await post('/orders/quote', { ...order, tableCode: code }, party)).status).toBe(200)
    expect(await post('/orders', { ...order, tableCode: code, scheduledFor: '2026-12-01T18:00:00.000Z' }, party))
      .toMatchObject({ status: 422, body: { code: 'order_time_unavailable' } })
    const placed = await post('/orders', { ...order, tableCode: code }, party)
    expect(placed.status).toBe(201)

    expect(await get(`/table-sessions/${code}`)).toMatchObject({ status: 403, body: { code: 'tab_private' } })
    const round = (await get(`/table-sessions/${code}`, party)).body.data.rounds[0]
    expect(round.orderId).toBe(placed.body.data.orderId)
    expect(round.items[0].name).toBe('A Dish')

    expect((await post(`/tabs/${tabId}/bill`, { tableCode: code, split: { mode: 'single_payer' } })).status).toBe(503)
    expect(await post(`/tabs/${tabId}/bill`, { tableCode: code, split: { mode: 'invalid' } }, party))
      .toMatchObject({ status: 422, body: { code: 'invalid_split', message: expect.stringContaining('50 cents') } })
    expect((await post(`/tabs/${tabId}/bill`, { tableCode: code, split: { mode: 'even', diners: 3 } }, party)).status).toBe(503)
    expect(await post(`/tabs/${tabId}/bill/status`, { tableCode: otherCode, reference: 'invalid' }, party))
      .toMatchObject({ status: 404, body: { code: 'table_not_found', message: expect.any(String) } })

    const saved = database.connection().query('SELECT table_id, tab_id FROM orders WHERE id = ?').get(round.orderId)
    expect(saved).toEqual({ table_id: tableId, tab_id: tabId })
  })

  test('an order is created and comes back with a way to follow it', async () => {
    const { productId } = shopWithADish()

    const { status, body } = await post('/orders', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 1 }],
    })

    expect(status).toBe(201)
    expect(body.data.trackingToken).toMatch(/^[0-9a-f]{24}$/)

    const orders = database.connection().query<{ n: number }, []>('SELECT COUNT(*) n FROM orders').get()

    expect(orders!.n).toBe(1)
  })

  test('a refused order is a 4xx, not a 500', async () => {
    // The difference matters to a client: one is "fix your request" and the
    // other is "try again later".
    shopWithADish()

    const { status, body } = await post('/orders', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId: 999_999, quantity: 1 }],
    })

    expect(status).toBeGreaterThanOrEqual(400)
    expect(status).toBeLessThan(500)
    expect(String(body.message)).toMatch(/no longer on the menu/)
  })

  test('tracking a token nobody has is a 404', async () => {
    expect((await get('/orders/track/deadbeefdeadbeefdeadbeef')).status).toBe(404)
  })

  test('tracking a real token finds the order', async () => {
    const { productId } = shopWithADish()
    const placed = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] })

    const { status, body } = await get(`/orders/track/${placed.body.data.trackingToken}`)

    expect(status).toBe(200)
    expect(body.data.status).toBe('PENDING')
    expect(body.data.totalCents).toBe(placed.body.data.pricing.totalCents)
    expect(body.data.business.slug).toBe('a-shop')
  })

  test('the receipt provides a review QR only after handover', async () => {
    const { productId } = shopWithADish()
    const order = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] })
    const { orderId, trackingToken } = order.body.data
    const tracking = `/orders/track/${trackingToken}`

    expect((await get(`${tracking}/review-code`)).status).toBe(404)
    database.connection().query("UPDATE orders SET status = 'DELIVERED' WHERE id = ?").run(orderId)

    expect((await get(tracking)).body.data.reviewPath).toBe('/places/a-shop#reviews')

    const qr = await route.handleRequest(new Request(`http://localhost${tracking}/review-code`))
    expect(qr.status).toBe(200)
    expect(qr.headers.get('content-type')).toContain('image/svg+xml')
    expect(await qr.text()).toContain('<svg')
  })
})
