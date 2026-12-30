import { describe, expect, test } from 'bun:test'
import { env } from '@stacksjs/env'
import { route } from '@stacksjs/router'
import { marketplaceOverview } from '../../app/Actions/Admin/marketplace-overview'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { farmDate } from '../../app/Actions/Csa/calendar'
import { assertDatabaseCount, assertDatabaseHas, factory } from '../support/database'
import { mailFake } from '@stacksjs/testing'
import { routeHarness } from '../support/route-harness'

/** What the operations dashboard may read and change: listings, moderation, order support, markets and claims, and how little the public demo operator reaches. */

const { database, get, CSRF, post, testAt, seedShop, shopWithADish, signIn, realAndDemoKitchens, deliveriesAtBothKitchens, read } = routeHarness()

describe('operations over HTTP', () => {
  // Mid-morning in Los Angeles: past 05:00, so today's boxes are due for packing.
  testAt(new Date('2026-12-16T18:00:00Z'), 'only operations sees grouped farm holds without member identifiers or destinations', async () => {
    const { businessId, marketId } = seedShop({ type: 'farm', offers_delivery: 1 })
    const timezone = 'America/Los_Angeles'
    const date = farmDate(new Date(), timezone).date
    expect(date).toBe('2026-12-16')
    database.connection().query('UPDATE markets SET timezone = ?, name = ? WHERE id = ?').run(timezone, 'Test Market', marketId)
    const [planId] = database.seed('csa_plans', [factory.csaPlan({ business_id: businessId, offers_delivery: 1 })])
    for (const name of ['First private member', 'Second private member']) {
      const [customerId] = database.seed('customers', [{ name, email: crypto.randomUUID() + '@example.invalid', avatar: '' }])
      database.seed('csa_subscriptions', [{
        csa_plan_id: planId,
        customer_id: customerId,
        status: 'active',
        fulfilment: 'delivery',
        next_box_at: date,
        delivery_address: 'A private destination',
      }])
    }
    const path = '/admin/farm-box-holds'
    expect((await get(path, { authorization: `Bearer ${await signIn(['farmer'])}` })).status).toBe(403)
    const request = new Request('http://localhost' + path, { headers: { authorization: `Bearer ${await signIn(['admin'])}` } })
    const response = await route.handleRequest(request)
    expect(response?.headers.get('cache-control')).toBe('private, no-store')
    const result = await read(response)
    expect(result.status).toBe(200)
    expect(result.body.data).toEqual([{
      key: `${businessId}:${date}:address_unconfirmed`,
      farm: 'A Shop', market: 'Test Market', packingDate: date, reason: 'address_unconfirmed', count: 2,
    }])
  })

  test('guard findings follow the dashboard locale, with the request locale as fallback', async () => {
    seedShop()
    const token = await signIn(['admin'])
    const headers = { authorization: `Bearer ${token}` }

    for (const [locale, title, contactDetail] of [
      ['de', 'Nur Sandbox-Zahlungen', 'Kundendatensatz'],
      ['nl', 'Alleen sandbox-betalingen', 'klantregel'],
      ['unsupported', 'Sandbox payments only', 'customer row'],
    ]) {
      const { status, body } = await get(`/admin/guards?locale=${locale}`, headers)

      expect(status).toBe(200)
      expect(body.data.results.find((check: { key: string }) => check.key === 'payments').title).toBe(title)
      const contact = body.data.results.find((check: { key: string }) => check.key === 'contact')
      expect(contact.detail).toContain(`${contact.detailValues.count} ${contactDetail}`)
    }
  })

  test('operations can correct a public listing without changing its URL or attribution', async () => {
    const { marketId } = seedShop({ source: 'fsq', source_id: 'fsq-existing' })
    database.seed('businesses', [factory.business({ slug: 'private-kitchen', type: 'home_kitchen', market_id: marketId })])
    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const path = '/admin/listings/a-shop/details'
    expect((await get(path, merchant)).status).toBe(403)
    expect((await post(path, {}, merchant)).status).toBe(403)
    expect((await get('/admin/listings/private-kitchen/details', operator)).status).toBe(404)
    const { status, body: { data: original } } = await get(path, operator)
    expect(status).toBe(200)
    expect(original).toMatchObject({ slug: 'a-shop', source: 'fsq', details: { name: 'A Shop' } })

    const details = {
      name: 'Bluebird Café', description: 'Seasonal food and coffee.', cuisine: 'Bakery',
      phone: '+49 202 123456', website: 'https://example.test/menu',
    }
    const revision = original.revision
    expect((await post(path, { revision, details: { ...details, website: 'javascript:void(0)' } }, operator)).status).toBe(422)
    expect((await post(path, { revision, details: { ...details, phone: 'call us' } }, operator)).status).toBe(422)
    expect((await post(path, { revision, details }, operator)).status).toBe(200)
    expect((await post(path, { revision, details: original.details }, operator)).status).toBe(409)
    expect((await post('/admin/listings/private-kitchen/details', { revision, details }, operator)).status).toBe(404)

    const { body: { data: place } } = await get('/businesses/a-shop')
    expect(place.business).toMatchObject({ ...details, slug: 'a-shop', source: 'fsq', source_id: 'fsq-existing', market_id: marketId })
    expect(placeViewModel(place)).toMatchObject({ phoneLink: 'tel:+49202123456', website: details.website })
    expect(placeViewModel({ business: { ...place.business, type: 'home_kitchen' } })).toMatchObject({ phoneLink: '', website: '' })
    expect((await get('/businesses?q=Bluebird')).body.data.map((row: { slug: string }) => row.slug)).toEqual(['a-shop'])
  })

  test('operations can reach every matching listing when two pages share the same name', async () => {
    const { marketId } = seedShop()
    database.seed('businesses', Array.from({ length: 240 }, (_, index) => factory.business({
      name: 'Bakery',
      slug: `bakery-${index}`,
      market_id: marketId,
    })))
    const rows = Array.from({ length: 62 }, (_, index) => ({
      name: 'Café: Linden',
      slug: `listing-${index}`,
      market_id: marketId,
      deleted_at: index === 60 ? '2026-03-01T00:00:00.000Z' : null,
    }))
    database.seed('businesses', rows.map(row => factory.business(row)))
    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const search = '/admin/listings?q=' + encodeURIComponent('CAFÉ: LINDEN')
    const first = await get(search, operator)

    expect(first.status).toBe(200)
    expect(first.body.data.map((row: { slug: string }) => row.slug)).toEqual(rows.slice(0, 60).map(row => row.slug))
    expect(first.body.nextCursor).toEqual(expect.any(String))
    const next = search + '&after=' + encodeURIComponent(first.body.nextCursor)
    const second = await get(next, operator)
    expect(second.status).toBe(200)
    expect(second.body.data).toMatchObject([{ slug: 'listing-60', hidden: true }, { slug: 'listing-61', hidden: false }])
    expect(second.body.nextCursor).toBeNull()
    expect((await get(next, merchant)).status).toBe(403)
    expect((await get(search + '&after=invalid', operator)).status).toBe(422)
  })

  test('operations can find orderable listings without an active user allowed on their kitchen board', async () => {
    const { marketId } = seedShop()
    const [staffed, inactive, customer] = database.seed('teams', ['Staffed', 'Inactive', 'Customer'].map(name => ({ name })))
    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const farmOwner = { authorization: `Bearer ${await signIn(['farmer'], 'kitchen-farmer@example.invalid')}` }
    await signIn(['merchant'], 'inactive-merchant@example.invalid')
    await signIn(['customer'], 'kitchen-customer@example.invalid')
    const userId = (email: string) => database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!.id
    database.seed('team_members', [
      { team_id: staffed, user_id: userId('kitchen-farmer@example.invalid'), role: 'owner', status: 'active' },
      { team_id: inactive, user_id: userId('inactive-merchant@example.invalid'), role: 'owner', status: 'suspended' },
      { team_id: customer, user_id: userId('kitchen-customer@example.invalid'), role: 'owner', status: 'active' },
    ])
    const missing = Array.from({ length: 60 }, (_, i) => ({ name: 'Café Berg', slug: `cafe-berg-${i}`, team_id: inactive }))
    database.seed('businesses', [
      ...missing,
      { name: 'Café Berg', slug: 'cafe-berg-role-missing', team_id: customer },
      { name: 'Café Berg', slug: 'cafe-berg-staffed', team_id: staffed, type: 'farm' },
      { name: 'Café Berg', slug: 'cafe-berg-no-ordering', offers_pickup: 0 },
      { name: 'Café Berg', slug: 'cafe-berg-directory', is_partner: 0 },
    ].map(row => factory.business({
      market_id: marketId, is_partner: 1, offers_delivery: 0, offers_pickup: 1, offers_dine_in: 0, ...row,
    })))

    const path = '/admin/listings?kitchen=missing&q=' + encodeURIComponent('CAFÉ BERG')
    expect((await get(path)).status).toBe(401)
    expect((await get(path, farmOwner)).status).toBe(403)
    const response = await route.handleRequest(new Request(`http://localhost${path}`, { headers: operator }))
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const first = await read(response)
    expect(first.status).toBe(200)
    expect(first.body.data.map((row: { slug: string, kitchenAccess: string }) => [row.slug, row.kitchenAccess]))
      .toEqual(missing.map(row => [row.slug, 'missing']))
    const second = await get(`${path}&after=${encodeURIComponent(first.body.nextCursor)}`, operator)
    expect(second.body.data).toMatchObject([{ slug: 'cafe-berg-role-missing', kitchenAccess: 'missing' }])
    expect(second.body.nextCursor).toBeNull()

    const ready = await get('/admin/listings?q=cafe-berg-staffed', operator)
    expect(ready.body.data).toMatchObject([{ slug: 'cafe-berg-staffed', kitchenAccess: 'ready' }])
    expect((await get('/merchant/cafe-berg-staffed/board', farmOwner)).status).toBe(200)
    expect((await get('/merchant/cafe-berg-role-missing/board', farmOwner)).status).toBe(403)
    expect((await get('/admin/listings?q=cafe-berg-no-ordering', operator)).body.data).toMatchObject([{ kitchenAccess: null }])
    expect((await get('/admin/listings?q=cafe-berg-directory', operator)).body.data).toMatchObject([{ kitchenAccess: null }])
  })

  test('reports a published review and gives only operators a private moderation decision', async () => {
    const { businessId } = seedShop({ rating_average: 3, rating_count: 2 })
    const [authorId] = database.seed('customers', [{ name: 'Reviewer', email: 'review-author@example.invalid', avatar: '' }])
    const [reviewId] = database.seed('business_reviews', [
      { uuid: crypto.randomUUID(), business_id: businessId, customer_id: authorId, rating: 1, title: 'An advert', body: 'Unrelated promotion', is_published: 1 },
      { uuid: crypto.randomUUID(), business_id: businessId, customer_id: authorId, rating: 5, title: 'Great food', body: 'Fresh and tasty', is_published: 1 },
    ])
    const responses = await Promise.all(Array.from({ length: 2 }, () => post(
      `/reviews/${reviewId}/flag`, { reason: 'spam', details: 'Promotional text' }, { 'x-visitor': 'reviewflagtipamifixture' },
    )))
    expect(responses.map(response => response.status).sort()).toEqual([201, 409])
    const report = responses.find(response => response.status === 201)!

    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const queue = '/admin/review-flags'
    const decision = `${queue}/${report.body.data.flagId}/decide`
    expect((await get(queue)).status).toBe(401)
    expect((await get(queue, merchant)).status).toBe(403)
    expect((await post(decision, { decision: 'hide_review' }, merchant)).status).toBe(403)
    expect((await post(decision, { decision: 'invalid' }, operator)).status).toBe(422)

    const response = await route.handleRequest(new Request(`http://localhost${queue}`, { headers: operator }))
    expect(response?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(response)).body.data).toMatchObject([{ businessName: 'A Shop', reason: 'spam', reviewTitle: 'An advert' }])
    expect((await get('/admin/marketplace-overview', operator)).body.data.reviewFlags).toBe(1)
    expect((await post(decision, { decision: 'hide_review' }, operator)).body.data.status).toBe('hidden')
    expect((await get('/admin/marketplace-overview', operator)).body.data.reviewFlags).toBe(0)
    expect((await get(queue, operator)).body.data).toEqual([])
    expect((await get('/businesses/a-shop/reviews')).body.data.reviews.map((review: { title: string }) => review.title)).toEqual(['Great food'])
    assertDatabaseHas('businesses', { id: businessId, rating_average: 5, rating_count: 1 })
  })

  test('gives order support operators private decisions and a read-only historical refund audit', async () => {
    const { businessId } = seedShop()
    const [customerId] = database.seed('customers', [{ name: 'Support buyer', email: 'support-buyer@example.invalid', avatar: '' }])
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED',
      order_type: 'PICKUP', total_amount: 1100, currency: 'EUR', tracking_token: 'order-support-fixture',
    }])
    const [itemId] = database.seed('order_items', [{ order_id: orderId, product_name: 'Soup', price: 500, quantity: 2 }])
    // Support only approves money back on an order that was paid for.
    database.seed('payments', [{ uuid: crypto.randomUUID(), order_id: orderId, customer_id: customerId, amount: 1100, currency: 'EUR',
      transaction_id: 'pi_orderSupportFixture', payment_provider: 'stripe', method: 'creditCard', status: 'succeeded' }])
    const legacyRefund = crypto.randomUUID()
    const issue = (status: string, resolutionType: string, uuid = crypto.randomUUID()) => ({
      uuid, order_id: orderId, customer_id: customerId, status, category: 'missing_item', resolution_type: resolutionType,
      requested_cents: 550, approved_cents: resolutionType === 'refund' ? 550 : 0,
      affected_items_json: JSON.stringify([{ orderItemId: itemId, quantity: 1 }]),
    })
    const walletRefund = crypto.randomUUID()
    const [pending, recheck, historical, , card, wallet, credit, rejected, failed] = database.seed('order_issues', [
      issue('needs_review', 'pending_review'), issue('refund_uncertain', 'refund'),
      issue('auto_approved', 'refund', legacyRefund), issue('auto_approved', 'refund'),
      { ...issue('refunded', 'refund'), stripe_refund_id: 're_supportConfirmed', resolved_at: '2026-01-01T08:00:00Z' },
      { ...issue('refunded', 'refund', walletRefund), resolved_at: '2026-01-01T09:00:00Z' },
      { ...issue('credit_issued', 'credit'), approved_cents: 550, resolved_at: '2026-01-01T10:00:00Z' },
      { ...issue('rejected', 'rejected'), resolved_at: '2026-01-01T11:00:00Z' },
      { ...issue('refund_failed', 'refund'), stripe_refund_id: 're_supportFailed' },
    ])
    const [grantId] = database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: customerId, amount_cents: 550, currency: 'eur' }])
    const [allocationId] = database.seed('order_wallet_allocations', [{ order_id: orderId, store_credit_id: grantId, amount_cents: 550 }])
    database.seed('order_wallet_restorations', [{ order_issue_id: wallet, order_wallet_allocation_id: allocationId, amount_cents: 550 }])
    database.seed('ledger_entries', [legacyRefund, walletRefund].map(uuid => ({
      uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId,
      amount_cents: -550, currency: 'eur', kind: 'refund', external_reference: `order-issue:${uuid}`,
    })))

    const queue = '/admin/issues'
    const withResolved = `${queue}?includeResolved=1`
    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const overview = '/admin/marketplace-overview'
    expect((await get(overview, merchant)).status).toBe(403)
    const summary = await route.handleRequest(new Request(`http://localhost${overview}`, { headers: operator }))
    expect(summary?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(summary)).body.data).toEqual({
      deliveryIssues: 0, orderSupport: 3, paymentReview: 0, groups: 0, dineIn: 0, wallet: 0, destination: 0, processing: 0, farmBoxHolds: 0, claims: 0, reviewFlags: 0, reversals: 0,
    })
    expect((await get(queue)).status).toBe(401)
    expect((await get(queue, merchant)).status).toBe(403)
    expect((await get(withResolved, merchant)).status).toBe(403)
    expect((await get(`${queue}/${pending}/settlement`)).status).toBe(401)
    expect((await get(`${queue}/${pending}/settlement`, merchant)).status).toBe(403)
    expect((await get(`${queue}/${pending}/settlement`, operator)).status).toBe(404)
    expect((await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, merchant)).status).toBe(403)
    expect((await post(`${queue}/${recheck}/recheck`, {}, merchant)).status).toBe(403)
    const response = await route.handleRequest(new Request(`http://localhost${queue}`, { headers: operator }))
    expect(response?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(response)).body.data).toMatchObject([
      { id: pending, businessName: 'A Shop', currency: 'eur', orderClosed: false, connectedPayment: false,
        affectedItems: [{ orderItemId: itemId, name: 'Soup', quantity: 1 }], historicalRefund: false },
      { id: recheck, status: 'refund_uncertain', historicalRefund: false },
      { id: historical, status: 'auto_approved', historicalRefund: true },
      { id: failed, status: 'refund_failed', refundConfirmed: false, recentResolution: false },
    ])
    expect((await get(withResolved, operator)).body.data.slice(4)).toMatchObject([
      { id: rejected, status: 'rejected', refundConfirmed: false, recentResolution: true },
      { id: credit, status: 'credit_issued', refundConfirmed: false, recentResolution: true },
      { id: wallet, status: 'refunded', refundConfirmed: true, walletRestoredCents: 550, historicalRefund: false, recentResolution: true },
      { id: card, status: 'refunded', refundConfirmed: true, walletRestoredCents: 0, historicalRefund: false, recentResolution: true },
    ])
    expect((await post(`${queue}/${historical}/recheck`, {}, operator)).status).toBe(409)
    expect((await post(`${queue}/${historical}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(422)
    expect((await post(`${queue}/${recheck}/recheck`, {}, operator)).status).toBe(202)
    // The public demo operator cannot refund a real kitchen's order.
    const demoOperator = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    expect(await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, demoOperator)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    expect((await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, operator)).body.data.status).toBe('refund_pending')
    expect((await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(422)
    expect((await get(queue, operator)).body.data.map((row: { status: string }) => row.status))
      .toEqual(['refund_pending', 'refund_processing', 'auto_approved', 'refund_failed'])
    expect((await get(overview, operator)).body.data).toMatchObject({ orderSupport: 1, processing: 2 })
    const [accountId] = database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(), business_id: businessId, country: 'DE', stripe_account_id: 'acct_supportTest',
    }])
    database.seed('order_connect_payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, business_connect_account_id: accountId, stripe_account_id: 'acct_supportTest',
      currency: 'eur', total_cents: 1100, merchant_cents: 1000, tax_cents: 100, platform_cents: 0, courier_cents: 0,
    }])
    expect((await get(queue, operator)).body.data[0].connectedPayment).toBe(true)
    assertDatabaseCount('ledger_entries', 2)

    // The default list keeps only the latest 20 resolutions across all orders.
    const [otherOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED',
      order_type: 'PICKUP', total_amount: 1100, currency: 'EUR', tracking_token: 'other-order-support-fixture',
    }])
    database.seed('order_issues', Array.from({ length: 21 }, () => ({
      ...issue('rejected', 'rejected'), order_id: otherOrderId, resolved_at: '2026-02-01T08:00:00Z',
    })))
    const latest = (await get(withResolved, operator)).body.data
      .filter((row: { recentResolution: boolean }) => row.recentResolution)
    expect(latest).toHaveLength(20)
    expect(latest.every((row: { orderId: number }) => row.orderId === otherOrderId)).toBe(true)

    const lookup = `${withResolved}&orderId=${orderId}`
    expect((await get(lookup)).status).toBe(401)
    expect((await get(lookup, merchant)).status).toBe(403)
    for (const invalid of ['', '0', '1e0', '1.5', '9007199254740992'])
      expect((await get(`${withResolved}&orderId=${invalid}`, operator)).status).toBe(422)
    expect((await get(`${withResolved}&orderId=${otherOrderId + 1000}`, operator)).body.data).toEqual([])
    const exact = await route.handleRequest(new Request(`http://localhost${lookup}`, { headers: operator }))
    expect(exact?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(exact)).body.data.map((row: { id: number }) => row.id))
      .toEqual([pending, recheck, historical, failed, rejected, credit, wallet, card])
    expect((await get(`${withResolved}&orderId=${otherOrderId}`, operator)).body.data).toHaveLength(21)

    const [cancelledOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'CANCELLED',
      order_type: 'PICKUP', total_amount: 1100, currency: 'EUR', tracking_token: 'cancelled-order-support-fixture',
    }])
    const [superseded] = database.seed('order_issues', [{
      ...issue('refund_superseded', 'refund'), order_id: cancelledOrderId, affected_items_json: '[]', created_at: '2026-01-01 12:00:00',
    }])
    for (const list of [queue, withResolved, `${queue}?orderId=${cancelledOrderId}`, lookup])
      expect((await get(list, operator)).body.data.some((row: { id: number }) => row.id === superseded)).toBe(false)

    const cancelledLookup = `${withResolved}&orderId=${cancelledOrderId}`
    expect((await get(cancelledLookup, operator)).body.data).toMatchObject([{
      id: superseded, orderId: cancelledOrderId, status: 'refund_superseded', orderClosed: true, recentResolution: true,
      refundConfirmed: false, requestedCents: 550, approvedCents: 550, resolvedAt: null,
    }])
    expect((await post(`${queue}/${superseded}/recheck`, {}, operator)).status).toBe(409)
    expect((await post(`${queue}/${superseded}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(422)

    const [earlier] = database.seed('order_issues', [{
      ...issue('rejected', 'rejected'), order_id: cancelledOrderId, affected_items_json: '[]', resolved_at: '2026-01-01T11:00:00.000Z',
    }])
    expect((await get(cancelledLookup, operator)).body.data.map((row: { id: number }) => row.id)).toEqual([superseded, earlier])
  })

  test('authenticates Marketplace through the Stacks browser session and preserves refund permissions', async () => {
    const { authCookie, browserSessionCookie, createToken, startBrowserSession } = await import('@stacksjs/auth')
    const operatorEmail = 'session-operator@example.invalid'
    const token = await signIn(['demo-operator'], operatorEmail)
    const session = await startBrowserSession(token)
    expect(session).not.toBeNull()
    const cookie = browserSessionCookie(session!).split(';', 1)[0]!
    const queue = '/admin/issues?includeResolved=1'
    const resolvePath = '/admin/issues/999999/settlement/resolve'

    expect((await get(queue, { cookie })).status).toBe(200)
    expect((await get(queue, { cookie, authorization: 'Bearer malformed' })).status).toBe(401)
    expect((await post(resolvePath, { method: 'wallet_credit' }, { cookie })).status).toBe(403)
    expect((await post(resolvePath, { method: 'wallet_credit' }, { cookie: `${cookie}; X-CSRF-Token=${CSRF}` })).status).toBe(404)

    const shopperSession = await startBrowserSession(await signIn())
    expect(shopperSession).not.toBeNull()
    const shopperCookie = browserSessionCookie(shopperSession!).split(';', 1)[0]!
    expect((await get(queue, { cookie: shopperCookie })).status).toBe(403)

    const operator = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(operatorEmail)!
    const restricted = await createToken(operator.id, 'restricted Marketplace test', ['orders.read'])
    const restrictedCookie = authCookie(restricted.plainTextToken).split(';', 1)[0]!
    expect((await get(queue, { cookie: restrictedCookie })).status).toBe(401)
    expect((await get(queue, { authorization: `Bearer ${restricted.plainTextToken}` })).status).toBe(401)
  })

  test('shows the failed card portion first and keeps a second refund decision open during settlement review', async () => {
    const { businessId } = seedShop()
    const [customerId] = database.seed('customers', [{ name: 'Support buyer', email: 'settlement-review@example.invalid', avatar: '' }])
    const [orderId, otherOrderId] = database.seed('orders', ['settlement', 'separate-order'].map(tracking_token => ({
      uuid: crypto.randomUUID(), tracking_token, business_id: businessId, customer_id: customerId,
      status: 'DELIVERED', order_type: 'PICKUP', total_amount: 1100, currency: 'EUR',
    })))
    database.seed('payments', [orderId, otherOrderId].map(order_id => ({ uuid: crypto.randomUUID(), order_id, customer_id: customerId,
      amount: 1100, currency: 'EUR', transaction_id: `pi_settlement${order_id}`, payment_provider: 'stripe', method: 'creditCard', status: 'succeeded' })))
    const issue = {
      order_id: orderId, customer_id: customerId, category: 'missing_item', resolution_type: 'pending_review',
      requested_cents: 550, affected_items_json: '[]',
    }
    const [pending, other, settlement] = database.seed('order_issues', [
      { ...issue, uuid: crypto.randomUUID(), status: 'needs_review' },
      { ...issue, uuid: crypto.randomUUID(), status: 'needs_review', order_id: otherOrderId },
      {
        ...issue, uuid: crypto.randomUUID(), status: 'refund_settlement_review', resolution_type: 'refund',
        requested_cents: 700, approved_cents: 550, stripe_refund_id: 're_firstRefund',
      },
    ])
    const [credit] = database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: customerId, amount_cents: 200, currency: 'eur' }])
    const [allocation] = database.seed('order_wallet_allocations', [{ order_id: orderId, store_credit_id: credit, amount_cents: 200 }])
    database.seed('order_wallet_restorations', [{ order_issue_id: settlement, order_wallet_allocation_id: allocation, amount_cents: 200 }])

    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const queue = '/admin/issues'
    expect((await get(queue, operator)).body.data).toMatchObject([
      { id: settlement, failedCardRefundCents: 350, walletRestoredCents: 200 },
      { id: pending, refundSettlementReviewId: settlement },
      { id: other, refundSettlementReviewId: null },
    ])
    expect((await get(`${queue}?orderId=${orderId}`, operator)).body.data).toHaveLength(2)
    expect((await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(409)
    assertDatabaseHas('order_issues', { id: pending, status: 'needs_review', resolution_type: 'pending_review' })
    assertDatabaseCount('jobs', 0)
    expect((await post(`${queue}/${other}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(200)
    expect((await post(`${queue}/${pending}/decide`, { decision: 'reject' }, operator)).status).toBe(200)

    // Settlement resolution endpoint requires payments.review permission and validates inputs
    expect((await post(`${queue}/${settlement}/settlement/resolve`, { method: 'wallet_credit' })).status).toBe(401)
    const shopper = { authorization: `Bearer ${await signIn([])}` }
    expect((await post(`${queue}/${settlement}/settlement/resolve`, { method: 'wallet_credit' }, shopper)).status).toBe(403)
    expect((await post(`${queue}/${settlement}/settlement/resolve`, { method: 'invalid' }, operator)).status).toBe(422)
    expect((await post(`${queue}/${settlement}/settlement/resolve`, { method: 'external_transfer', reference: '' }, operator)).status).toBe(422)
    expect((await post(`${queue}/999999/settlement/resolve`, { method: 'wallet_credit' }, operator)).status).toBe(404)

    // Once resolved, both Marketplace operators and buyers see the reimbursement while operator-only Stripe IDs stay private to operators
    const reimbursedAt = new Date().toISOString()
    database.seed('order_issue_reimbursements', [{
      uuid: crypto.randomUUID(), order_issue_id: settlement, order_id: orderId, customer_id: customerId,
      original_stripe_refund_id: 're_firstRefund', method: 'external_transfer', amount_cents: 350, currency: 'eur',
      reference: 'BANK-REF-8841', store_credit_id: null, operator_user_id: 1, note: 'Sent via SEPA', reimbursed_at: reimbursedAt,
    }])
    database.connection().query('UPDATE order_issues SET status = ?, resolved_at = ? WHERE id = ?').run('refund_reimbursed', reimbursedAt, settlement!)
    const resolvedQueue = await get(`${queue}?includeResolved=1&orderId=${orderId}`, operator)
    expect(resolvedQueue.status).toBe(200)
    expect(resolvedQueue.body.data.find((row: any) => row.id === settlement)).toMatchObject({
      status: 'refund_reimbursed', recentResolution: true, walletRestoredCents: 200,
      reimbursement: {
        method: 'external_transfer', amountCents: 350, currency: 'eur', reference: 'BANK-REF-8841',
        originalStripeRefundId: 're_firstRefund',
      },
    })
    const buyerEmail = 'settlement-buyer@example.invalid'
    const buyerToken = await signIn([], buyerEmail)
    const buyerUser = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(buyerEmail)!
    database.connection().query('UPDATE customers SET user_id = ? WHERE id = ?').run(buyerUser.id, customerId!)
    const buyerIssues = await get('/orders/settlement/issues', { authorization: `Bearer ${buyerToken}` })
    expect(buyerIssues.status).toBe(200)
    const buyerRow = buyerIssues.body.data.find((row: any) => row.id === settlement)
    expect(buyerRow).toMatchObject({
      status: 'refund_reimbursed', walletRestoredCents: 200,
      reimbursement: { method: 'external_transfer', amountCents: 350, currency: 'eur', reimbursedAt },
    })
    expect(buyerRow.reimbursement.originalStripeRefundId).toBeUndefined()
    expect(buyerRow.reimbursement.note).toBeUndefined()
  })

  test('only an administrator can pause new orders and share sign-ups in one market', async () => {
    const { businessId, productId } = shopWithADish({ type: 'farm' })
    const { market_id: marketId } = database.connection()
      .query<{ market_id: number }, [number]>('SELECT market_id FROM businesses WHERE id = ?').get(businessId)!
    const [inactive] = database.seed('markets', [factory.market({ slug: 'future-market', is_active: 0 })])
    const [planId] = database.seed('csa_plans', [factory.csaPlan({ business_id: businessId })])
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const buyer = { 'x-visitor': 'marketorderbuyer123456789' }
    const member = { 'x-visitor': 'marketsharebuyer123456789' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const share = { planId, fulfilment: 'pickup' }
    const path = `/admin/markets/${marketId}/orders`

    const initial = await post('/orders', order, buyer)
    expect(initial.status).toBe(201)
    const membership = await post('/csa/join', share, member)
    expect(membership.status).toBe(201)
    expect((await get('/admin/markets')).status).toBe(401)
    expect((await post(path, { paused: true })).status).toBe(401)
    expect((await get('/admin/markets', demo)).body).toMatchObject({ canManage: false, data: [
      { id: marketId, active: true, ordersPaused: false }, { id: inactive, active: false, ordersPaused: false },
    ] })
    expect((await get('/admin/markets', merchant)).status).toBe(403)
    for (const headers of [demo, merchant])
      expect((await post(path, { paused: true }, headers)).status).toBe(403)
    expect((await post(path, { paused: 'true' }, admin)).status).toBe(422)
    expect((await post(`/admin/markets/${inactive}/orders`, { paused: false }, admin)).status).toBe(409)
    expect((await post(path, { paused: true }, admin)).body.data).toEqual({ ordersPaused: true })
    expect((await get('/admin/markets', admin)).body).toMatchObject({ canManage: true, data: [
      { id: marketId, active: true, ordersPaused: true }, { id: inactive, active: false, ordersPaused: false },
    ] })
    expect((await get('/businesses/a-shop')).body.data.ordersPaused).toBe(true)
    expect((await get('/businesses/a-shop/menu')).body.data.business.ordersPaused).toBe(true)
    expect((await get('/businesses')).body.data).toMatchObject([{ slug: 'a-shop', ordersPaused: true }])
    expect((await get('/businesses?partners_only=1')).body.data).toEqual([])
    expect((await get('/csa/a-shop/plans')).body.data[0].ordersPaused).toBe(true)
    expect((await post('/orders/quote', order, buyer)).body.code).toBe('market_orders_paused')
    expect((await post('/orders', order, buyer)).body.code).toBe('market_orders_paused')
    expect((await post('/csa/join', share, buyer)).status).toBe(422)
    expect((await get('/csa/mine', member)).body.data).toMatchObject([{ status: 'active' }])
    expect((await get(`/orders/track/${initial.body.data.trackingToken}`)).body.data.status).toBe('PENDING')
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('csa_subscriptions', 1)

    const { packCsaBoxes } = await import('../../app/Actions/Csa/boxes')
    expect(await packCsaBoxes(new Date(`${membership.body.data.nextBoxAt}T16:00:00Z`))).toMatchObject({ packed: 1 })
    assertDatabaseHas('csa_boxes', { csa_subscription_id: membership.body.data.subscriptionId, packing_date: membership.body.data.nextBoxAt })

    expect((await post(path, { paused: false }, admin)).body.data).toEqual({ ordersPaused: false })
    expect((await get('/businesses/a-shop/menu')).body.data.business.ordersPaused).toBe(false)
    expect((await get('/businesses?partners_only=1')).body.data).toMatchObject([{ slug: 'a-shop', ordersPaused: false }])
    expect((await post('/orders/quote', order, buyer)).status).toBe(200)
    expect((await post('/orders', order, buyer)).status).toBe(201)
    expect((await post('/csa/join', share, buyer)).status).toBe(201)
  })

  test('guests and merchants cannot decide a listing claim', async () => {
    seedShop({ is_partner: 0 })
    const { body } = await post('/businesses/a-shop/claim', {
      name: 'A Claimant',
      email: 'claimant@example.invalid',
    })
    const path = `/claims/${body.data.claimId}/approved`
    const token = await signIn(['merchant'])

    expect((await post(path, {})).status).toBe(401)
    expect((await post(path, {}, { authorization: `Bearer ${token}` })).status).toBe(403)
  })

  test('an admin can decide a pending listing claim once', async () => {
    const { businessId } = seedShop({ is_partner: 0 })
    const approve = await post('/businesses/a-shop/claim', {
      name: 'A Claimant',
      email: 'claimant@example.invalid',
    })
    const [otherId] = database.seed('businesses', [factory.business({ slug: 'other-listing', is_partner: 0 })])
    const reject = await post('/businesses/other-listing/claim', {
      name: 'Another Claimant',
      email: 'another@example.invalid',
    })
    const approvePath = `/claims/${approve.body.data.claimId}`
    const rejectPath = `/claims/${reject.body.data.claimId}`
    const headers = { authorization: `Bearer ${await signIn(['admin'])}` }

    expect((await post(`${approvePath}/approved`, {}, headers)).status).toBe(200)
    expect((await post(`${rejectPath}/rejected`, {}, headers)).status).toBe(200)
    expect((await post(`${approvePath}/rejected`, {}, headers)).status).toBe(422)
    assertDatabaseHas('businesses', { id: businessId, is_claimed: 1 })
    assertDatabaseHas('businesses', { id: otherId, is_claimed: 0 })
    assertDatabaseHas('claims', { id: approve.body.data.claimId, status: 'approved' })
    assertDatabaseHas('claims', { id: reject.body.data.claimId, status: 'rejected' })
  })

  test('the public demo operator cannot decide or read a real claim, only the demo\'s own', async () => {
    mailFake()
    seedShop({ is_partner: 0 })
    database.seed('businesses', [factory.business({ slug: 'demo-listing', is_partner: 0 })])
    const real = await post('/businesses/a-shop/claim', { name: 'Lena Hof', email: 'lena@a-shop.de' })
    const demoClaim = await post('/businesses/demo-listing/claim', { name: 'Demo Owner', email: 'owner@example.invalid' })
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }

    const refused = await post(`/claims/${real.body.data.claimId}/approved`, {}, demo)
    expect(refused).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    expect((await post(`/claims/${real.body.data.claimId}/rejected`, {}, demo)).status).toBe(403)
    assertDatabaseHas('claims', { id: real.body.data.claimId, status: 'pending' })
    expect((await get('/claims', demo)).body.data.map((claim: { id: number }) => claim.id)).toEqual([demoClaim.body.data.claimId])
    expect((await get('/admin/marketplace-overview', demo)).body.data.claims).toBe(1)
    expect((await get('/admin/marketplace-overview', admin)).body.data.claims).toBe(2)

    expect((await post(`/claims/${demoClaim.body.data.claimId}/rejected`, {}, demo)).status).toBe(200)
    expect((await post(`/claims/${real.body.data.claimId}/rejected`, {}, admin)).status).toBe(200)
  })

  test('the public demo operator cannot change a real listing through a claim filed under a demo address', async () => {
    mailFake()
    const { businessId } = seedShop({ is_partner: 0, phone: '+1 310 555 0100' })
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const [demoPlace] = database.seed('businesses', [factory.business({ slug: 'aster-and-ash', is_partner: 1 })])
    const file = async (intent: string, email: string) => (await post('/businesses/a-shop/claim', {
      name: 'A Stranger', email, intent, phone: '+1 900 555 0199',
    })).body.data.claimId as number
    const removal = await file('remove_listing', 'x@a.test')
    const takeover = await file('claim_manage', 'y@a.test')
    // The form refuses a partner place, so the demo's own claims are seeded.
    const pending = { status: 'pending', claimant_name: 'Demo Owner', claimant_email: 'owner@example.invalid' }
    const [onDemo] = database.seed('claims', [{
      ...pending, business_id: demoPlace!, message: '[[tipami-claim:{"intent":"update_info","phone":"+1 900 555 0199"}]]\n',
    }])
    const [proposal] = database.seed('claims', [{ ...pending, business_id: null, message: '', proposed_listing: '{"name":"Nowhere"}' }])

    for (const id of [removal, takeover, proposal])
      expect(await post(`/claims/${id}/approved`, {}, demo)).toMatchObject({ status: 403, body: { code: 'demo_scope_approve' } })
    assertDatabaseHas('businesses', { id: businessId, deleted_at: null, is_claimed: 0, phone: '+1 310 555 0100' })
    expect((await post(`/claims/${takeover}/rejected`, {}, demo)).status).toBe(200)
    expect((await post(`/claims/${onDemo}/approved`, {}, demo)).status).toBe(200)
    assertDatabaseHas('businesses', { id: demoPlace!, phone: '+1 900 555 0199' })
  })

  test('the public demo operator records payouts only for the demo\'s own places', async () => {
    const [realId, demoId] = database.seed('businesses', [
      factory.business({ slug: 'a-real-kitchen' }),
      factory.business({ slug: 'aster-and-ash' }),
    ])
    database.seed('ledger_entries', [realId, demoId].map(partyId => ({
      uuid: crypto.randomUUID(), party_type: 'business', party_id: partyId, kind: 'delivery_fee', currency: 'eur', amount_cents: 550,
    })))
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const payout = { amountCents: 550, currency: 'eur', requestId: crypto.randomUUID() }

    expect(await post(`/money/business/${realId}/payout`, payout, demo)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    expect(database.connection().query("SELECT COUNT(*) AS n FROM ledger_entries WHERE kind = 'payout'").get()).toEqual({ n: 0 })
    expect((await post(`/money/business/${demoId}/payout`, { ...payout, requestId: crypto.randomUUID() }, demo)).body.data)
      .toEqual({ currency: 'eur', paidCents: 550 })
  })

  test('the public demo operator sees, reads and rechecks only the demo\'s own order issues', async () => {
    const kitchens = await realAndDemoKitchens()
    const issueAt = (side: 'real' | 'demo', status: string) => ({
      uuid: crypto.randomUUID(), order_id: kitchens[side].orderId, customer_id: kitchens[side].customerId, status, category: 'missing_item',
      resolution_type: status === 'needs_review' ? 'pending_review' : 'refund', requested_cents: 500, approved_cents: 500, affected_items_json: '[]',
    })
    const [realIssue, demoIssue, realRecheck, demoRecheck] = database.seed('order_issues', [
      issueAt('real', 'needs_review'), issueAt('demo', 'needs_review'), issueAt('real', 'refund_uncertain'), issueAt('demo', 'refund_uncertain'),
    ])
    const { demo, admin } = kitchens
    const ids = (body: any) => body.data.map((issue: { id: number }) => issue.id).sort()

    expect(ids((await get('/admin/issues', demo.headers)).body)).toEqual([demoIssue, demoRecheck].sort())
    expect(ids((await get(`/admin/issues?orderId=${kitchens.real.orderId}`, demo.headers)).body)).toEqual([])
    expect(ids((await get('/admin/issues', admin)).body)).toEqual([realIssue, demoIssue, realRecheck, demoRecheck].sort())
    expect((await get('/admin/marketplace-overview', demo.headers)).body.data.orderSupport).toBe(2)
    expect((await get('/admin/marketplace-overview', admin)).body.data.orderSupport).toBe(4)

    expect(await get(`/admin/issues/${realIssue}/settlement`, demo.headers)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    expect((await get(`/admin/issues/${demoIssue}/settlement`, demo.headers)).status).toBe(404)
    expect((await get(`/admin/issues/${realIssue}/settlement`, admin)).status).toBe(404)

    expect(await post(`/admin/issues/${realRecheck}/recheck`, {}, demo.headers)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    expect((await post(`/admin/issues/${demoRecheck}/recheck`, {}, demo.headers)).status).toBe(202)
    expect((await post(`/admin/issues/${realRecheck}/recheck`, {}, admin)).status).toBe(202)
  })

  test('the public demo operator sees and retries only the demo\'s own deliveries', async () => {
    const { demo, admin, deliveries } = await deliveriesAtBothKitchens()
    const issues = async (headers: Record<string, string>) => {
      const { body } = await get('/admin/delivery-issues', headers)
      return {
        stops: body.data.map((issue: { stopId: number }) => issue.stopId).sort(),
        handovers: body.handovers.map((handover: { orderId: number }) => handover.orderId).sort(),
      }
    }
    expect(await issues(demo.headers)).toEqual({ stops: [deliveries.demo.stopId], handovers: [deliveries.demo.handoverOrderId] })
    expect((await get('/admin/marketplace-overview', demo.headers)).body.data.deliveryIssues).toBe(2)
    expect((await get('/admin/marketplace-overview', admin)).body.data.deliveryIssues).toBe(4)
    expect(await issues(admin)).toEqual({
      stops: [deliveries.real.stopId, deliveries.demo.stopId].sort(),
      handovers: [deliveries.real.handoverOrderId, deliveries.demo.handoverOrderId].sort(),
    })

    const retry = (side: 'real' | 'demo', headers: Record<string, string>) => post(`/admin/delivery-issues/${deliveries[side].stopId}/retry`, {}, headers)
    expect(await retry('real', demo.headers)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    expect((await retry('demo', demo.headers)).status).toBe(422)
    expect((await retry('real', admin)).status).toBe(422)

    const release = (side: 'real' | 'demo', headers: Record<string, string>) =>
      post(`/admin/delivery-assignments/${deliveries[side].routeId}/release`, { reason: 'Courier did not start' }, headers)
    expect(await release('real', demo.headers)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    assertDatabaseCount('delivery_assignment_releases', 0)
    expect((await release('demo', demo.headers)).body?.code).toBeUndefined()
    expect((await release('real', admin)).body?.code).toBeUndefined()
  })

  test('the public demo operator sees and assigns only the seeded couriers', async () => {
    const { demo, admin, deliveries, marketId } = await deliveriesAtBothKitchens()
    const coverage = async (headers: Record<string, string>) => {
      const { body } = await get('/admin/courier-coverage', headers)
      return {
        couriers: body.data.couriers.map((courier: { id: number }) => courier.id).sort(),
        assignments: body.data.assignments.map((assignment: { orderId: number }) => assignment.orderId).sort(),
        available: body.data.markets.find((market: { id: number }) => market.id === marketId)?.available,
      }
    }
    expect(await coverage(demo.headers)).toEqual({ couriers: [deliveries.demo.courierId], assignments: [deliveries.demo.assignedOrderId], available: 1 })
    expect(await coverage(admin)).toEqual({
      couriers: [deliveries.real.courierId, deliveries.demo.courierId].sort(),
      assignments: [deliveries.real.assignedOrderId, deliveries.demo.assignedOrderId].sort(),
      available: 2,
    })

    const assign = (side: 'real' | 'demo', headers: Record<string, string>) => post(`/admin/courier-coverage/${deliveries[side].courierId}/${marketId}`, { enabled: false }, headers)
    expect(await assign('real', demo.headers)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    assertDatabaseHas('courier_markets', { courier_id: deliveries.real.courierId, market_id: marketId })
    expect((await assign('demo', demo.headers)).status).toBe(200)
    expect((await assign('real', admin)).status).toBe(200)
  })

  test('the public demo operator curates only the demo\'s own listings and moderates only their reviews', async () => {
    const kitchens = await realAndDemoKitchens()
    const { demo, admin } = kitchens
    const flags: Record<string, number> = {}
    const held: Record<string, number> = {}
    for (const side of ['real', 'demo'] as const) {
      const { businessId, customerId } = kitchens[side]
      const review = (extra: Record<string, unknown>) => ({
        uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, rating: 1, title: 'Cold', body: `${side} words`, ...extra,
      })
      const [published, waiting] = database.seed('business_reviews', [review({ is_published: 1 }), review({ is_published: 0, held_at: '2026-12-01 10:00:00' })])
      ;[flags[side]] = database.seed('review_flags', [{ uuid: crypto.randomUUID(), business_review_id: published, customer_id: customerId, reason: 'spam' }])
      held[side] = waiting!
    }
    const refused = { status: 403, body: { code: 'demo_scope' } }
    const slugs = async (headers: Record<string, string>) => (await get('/admin/listings', headers)).body.data.map((listing: { slug: string }) => listing.slug).sort()
    expect(await slugs(demo.headers)).toEqual(['aster-and-ash'])
    expect(await slugs(admin)).toEqual(['a-real-kitchen', 'aster-and-ash'])

    const listing = '/admin/listings/a-real-kitchen'
    const own = '/admin/listings/aster-and-ash'
    expect(await get(`${listing}/details`, demo.headers)).toMatchObject(refused)
    expect((await get(`${own}/details`, demo.headers)).status).toBe(200)
    expect((await get(`${listing}/details`, admin)).status).toBe(200)
    expect(await post(`${listing}/details`, { revision: 'stale', details: {} }, demo.headers)).toMatchObject(refused)
    expect((await post(`${own}/details`, { revision: 'stale', details: {} }, demo.headers)).body?.code).toBeUndefined()
    expect(await get(`${listing}/merge?q=kitchen`, demo.headers)).toMatchObject(refused)
    expect((await get(`${own}/merge?q=kitchen`, demo.headers)).body?.code).toBeUndefined()
    expect(await post(`${listing}/restore`, {}, demo.headers)).toMatchObject(refused)
    expect((await post(`${own}/restore`, {}, demo.headers)).status).toBe(200)
    expect((await post(`${listing}/restore`, {}, admin)).status).toBe(200)

    const ids = async (path: string, headers: Record<string, string>) => (await get(path, headers)).body.data.map((row: { id: number }) => row.id).sort()
    expect(await ids('/admin/review-flags', demo.headers)).toEqual([flags.demo])
    expect(await ids('/admin/review-flags', admin)).toEqual([flags.real, flags.demo].sort())
    expect(await ids('/admin/review-holds', demo.headers)).toEqual([held.demo])
    expect(await ids('/admin/review-holds', admin)).toEqual([held.real, held.demo].sort())
    expect((await get('/admin/marketplace-overview', demo.headers)).body.data.reviewFlags).toBe(2)
    expect((await get('/admin/marketplace-overview', admin)).body.data.reviewFlags).toBe(4)

    expect(await post(`/admin/review-flags/${flags.real}/decide`, { decision: 'dismiss' }, demo.headers)).toMatchObject(refused)
    assertDatabaseHas('review_flags', { id: flags.real, status: 'pending' })
    expect((await post(`/admin/review-flags/${flags.demo}/decide`, { decision: 'dismiss' }, demo.headers)).status).toBe(200)
    expect((await post(`/admin/review-flags/${flags.real}/decide`, { decision: 'dismiss' }, admin)).status).toBe(200)
    expect(await post(`/admin/review-holds/${held.real}/decide`, { decision: 'publish' }, demo.headers)).toMatchObject(refused)
    assertDatabaseHas('business_reviews', { id: held.real, is_published: 0 })
    expect((await post(`/admin/review-holds/${held.demo}/decide`, { decision: 'reject' }, demo.headers)).status).toBe(200)
    expect((await post(`/admin/review-holds/${held.real}/decide`, { decision: 'reject' }, admin)).status).toBe(200)
  })

  test('the public demo operator reviews and rechecks only the demo\'s own payments', async () => {
    const kitchens = await realAndDemoKitchens({ status: 'PROCESSING' })
    const { demo, admin } = kitchens
    const sides = ['real', 'demo'] as const
    const plans: Record<string, number> = {}
    const cancellations: Record<string, number> = {}
    const dineRefunds: Record<string, number> = {}
    const cancelledOrders: Record<string, number> = {}
    const groups: Record<string, number> = {}
    for (const side of sides) {
      const { businessId, customerId, orderId } = kitchens[side]
      const [accountId] = database.seed('business_connect_accounts', [{ uuid: crypto.randomUUID(), business_id: businessId, country: 'DE', stripe_account_id: `acct_${side}` }])
      ;[plans[side]] = database.seed('order_connect_payments', [{
        uuid: crypto.randomUUID(), order_id: orderId, business_connect_account_id: accountId, stripe_account_id: `acct_${side}`, currency: 'eur',
        total_cents: 1000, merchant_cents: 900, tax_cents: 0, platform_cents: 100, courier_cents: 0, wallet_credit_cents: 0, cash_cents: 1000,
        transfer_state: 'review', transfer_review_reason: 'retries_exhausted',
      }])
      database.seed('payments', [{
        uuid: crypto.randomUUID(), order_id: orderId, transaction_id: `pi_${side}`, payment_provider: 'stripe', amount: 1000,
        currency: 'EUR', status: 'processing', method: 'creditCard', provider_captured_at: '2026-01-01 00:00:00',
      }])
      ;[cancelledOrders[side]] = database.seed('orders', [{
        uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'CANCELLED', order_type: 'PICKUP',
        total_amount: 1000, currency: 'EUR', tracking_token: crypto.randomUUID().replaceAll('-', ''),
      }])
      ;[cancellations[side]] = database.seed('delivery_cancellations', [{ uuid: crypto.randomUUID(), order_id: cancelledOrders[side], source: 'kitchen', payment_state: 'review' }])
      const [tableId] = database.seed('tables', [{ uuid: crypto.randomUUID(), business_id: businessId, label: '1', seats: 2, qr_token: crypto.randomUUID() }])
      const [tabId] = database.seed('tabs', [{ uuid: crypto.randomUUID(), business_id: businessId, table_id: tableId, status: 'closed', total_cents: 900, paid_cents: 900 }])
      const [shareId] = database.seed('dine_tab_shares', [{
        uuid: crypto.randomUUID(), tab_id: tabId, currency: 'eur', amount_cents: 900, share_number: 1, paid_at: 1700000000,
        stripe_checkout_id: `cs_test_${side}`, stripe_payment_id: `pi_dine_${side}`,
      }])
      ;[dineRefunds[side]] = database.seed('dine_share_refunds', [{
        uuid: crypto.randomUUID(), dine_tab_share_id: shareId, state: 'review', review_reason: 'ledger', amount_cents: 900, currency: 'eur', requested_at: 1,
      }])
      ;[groups[side]] = database.seed('group_orders', [{
        uuid: crypto.randomUUID(), code: crypto.randomUUID().replaceAll('-', '').slice(0, 24), business_id: businessId, customer_id: customerId,
        host_name: 'Host', status: 'locked', payment_mode: 'split',
      }])
      database.seed('group_checkouts', [{ group_order_id: groups[side], checkout: JSON.stringify({ placeBy: '2026-12-31T12:00:00Z' }), items: '[]' }])
      database.seed('group_order_shares', [{ uuid: crypto.randomUUID(), group_order_id: groups[side], member_key: 'host', member_name: 'Host', amount_cents: 500, currency: 'eur', status: 'paid' }])
    }
    const refused = { status: 403, body: { code: 'demo_scope' } }
    const field = (path: string, key: string, headers: Record<string, string>) => get(path, headers).then(({ body }) => body.data.map((row: Record<string, number>) => row[key]).sort())
    const counts = { paymentReview: 1, groups: 1, destination: 1, wallet: 1, dineIn: 1 }
    expect((await get('/admin/marketplace-overview', demo.headers)).body.data).toMatchObject(counts)
    expect((await get('/admin/marketplace-overview', admin)).body.data).toMatchObject(Object.fromEntries(Object.keys(counts).map(key => [key, 2])))

    // A confined account can have no businesses, or enough that binding its
    // IDs separately for each badge would exhaust SQLite's parameter limit.
    const claimant = () => false
    const businesses = new Set(Array.from({ length: 4000 }, (_, i) => 1_000_000 + i))
    businesses.add(kitchens.demo.businessId)
    expect(await marketplaceOverview({ businesses, claimant })).toMatchObject(counts)
    expect(await marketplaceOverview({ businesses: new Set(), claimant })).toMatchObject({
      paymentReview: 0, groups: 0, destination: 0, wallet: 0, dineIn: 0,
    })

    // Each queue: the demo's own row for the demo operator, every row for an administrator.
    for (const [path, key, ids] of [
      ['/admin/wallet-transfers', 'orderId', [kitchens.real.orderId, kitchens.demo.orderId]],
      ['/admin/destination-settlements', 'orderId', [kitchens.real.orderId, kitchens.demo.orderId]],
      ['/admin/cancellation-payments', 'id', [cancellations.real, cancellations.demo]],
      ['/admin/dine-refunds', 'id', [dineRefunds.real, dineRefunds.demo]],
      ['/admin/unplaced-group-payments', 'groupId', [groups.real, groups.demo]],
    ] as const) {
      expect({ path, ids: await field(path, key, demo.headers) }).toEqual({ path, ids: [ids[1]] })
      expect({ path, ids: await field(path, key, admin) }).toEqual({ path, ids: [...ids].sort() })
    }

    // Each detail and recheck: refused for a real row, the route's own answer for the demo's.
    for (const [method, real, own] of [
      ['GET', `/admin/cancellation-payments/by-order/${cancelledOrders.real}`, `/admin/cancellation-payments/by-order/${cancelledOrders.demo}`],
      ['GET', `/admin/cancellation-payments/${cancellations.real}/refund-evidence`, `/admin/cancellation-payments/${cancellations.demo}/refund-evidence`],
      ['POST', `/admin/wallet-transfers/${kitchens.real.orderId}/recheck`, `/admin/wallet-transfers/${kitchens.demo.orderId}/recheck`],
      ['POST', `/admin/destination-settlements/${kitchens.real.orderId}/recheck`, `/admin/destination-settlements/${kitchens.demo.orderId}/recheck`],
      ['POST', `/admin/dine-refunds/${dineRefunds.real}/recheck`, `/admin/dine-refunds/${dineRefunds.demo}/recheck`],
    ] as const) {
      const call = (path: string, headers: Record<string, string>) => method === 'GET' ? get(path, headers) : post(path, {}, headers)
      expect({ real, ...await call(real, demo.headers) }).toMatchObject({ real, ...refused })
      expect({ own, code: (await call(own, demo.headers)).body?.code }).toEqual({ own, code: undefined })
      expect({ real, code: (await call(real, admin)).body?.code }).toEqual({ real, code: undefined })
    }

    expect((await get('/admin/connect-transfer-balance', demo.headers)).status).toBe(200)
    const previousMode = env.TIPAMI_STRIPE_MODE
    env.TIPAMI_STRIPE_MODE = 'live' as never
    try {
      // With payments live, the platform's balance and every recheck are real money, the demo's included.
      expect(await get('/admin/connect-transfer-balance', demo.headers)).toMatchObject(refused)
      expect(await post(`/admin/dine-refunds/${dineRefunds.demo}/recheck`, {}, demo.headers)).toMatchObject(refused)
      expect((await get('/admin/connect-transfer-balance', admin)).status).toBe(200)
    }
    finally {
      env.TIPAMI_STRIPE_MODE = previousMode as never
    }
  })

  test('the public demo operator reads only the demo\'s own statements, balances, couriers and payout accounts', async () => {
    const [marketId] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
    const [realId, demoId] = database.seed('businesses', [
      factory.business({ slug: 'a-real-kitchen', uuid: crypto.randomUUID(), is_partner: 1, market_id: marketId }),
      factory.business({ slug: 'aster-and-ash', uuid: crypto.randomUUID(), is_partner: 1, market_id: marketId }),
    ])
    const [realRider, demoRider] = database.seed('users', ['rider@example.com', 'rider@tipami.test'].map(email => ({
      uuid: crypto.randomUUID(), name: 'A Rider', email, password: 'x',
    })))
    const [realCourier, demoCourier] = database.seed('couriers', [factory.courier({ user_id: realRider }), factory.courier({ user_id: demoRider })])
    database.seed('ledger_entries', [
      ...[['business', realId], ['business', demoId], ['courier', realCourier], ['courier', demoCourier], ['platform', 0]].map(([partyType, partyId]) => ({
        uuid: crypto.randomUUID(), party_type: partyType, party_id: partyId, kind: 'delivery_fee', currency: 'eur', amount_cents: 550,
      })),
    ])
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const parties = (body: any) => body.data.map((row: { partyType: string, partyId: number }) => `${row.partyType}:${row.partyId}`).sort()

    expect(parties((await get('/money/balances', demo)).body)).toEqual([`business:${demoId}`, `courier:${demoCourier}`])
    expect(parties((await get('/money/balances', admin)).body)).toEqual(
      [`business:${demoId}`, `business:${realId}`, `courier:${demoCourier}`, `courier:${realCourier}`, 'platform:0'].sort(),
    )

    for (const party of [`business/${realId}`, `courier/${realCourier}`, 'platform/0', 'tax/0']) {
      expect({ party, ...await get(`/money/${party}`, demo) }).toMatchObject({ party, status: 403, body: { code: 'demo_scope' } })
      expect({ party, status: (await get(`/money/${party}`, admin)).status }).not.toEqual({ party, status: 403 })
    }
    expect((await get(`/money/business/${demoId}`, demo)).status).toBe(200)
    expect((await get(`/money/courier/${demoCourier}`, demo)).status).toBe(200)

    expect((await get('/couriers-list', demo)).body.data.map((courier: { id: number }) => courier.id)).toEqual([demoCourier])
    expect((await get('/couriers-list', admin)).body.data.map((courier: { id: number }) => courier.id).sort()).toEqual([realCourier, demoCourier].sort())

    expect(await get(`/courier/${realCourier}/connect`, demo)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    expect((await get(`/courier/${demoCourier}/connect`, demo)).status).toBe(200)
    expect((await get(`/courier/${realCourier}/connect`, admin)).status).toBe(200)

    expect(await get('/manage/a-real-kitchen/stripe-connect', demo)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    expect((await get('/manage/aster-and-ash/stripe-connect', demo)).body.data).toMatchObject({ connected: false, canOnboard: false })
    expect((await get('/manage/a-real-kitchen/stripe-connect', admin)).status).toBe(200)
  })

  test('an administrator can merge duplicates while preserving buyer content, attribution and old URLs', async () => {
    const { marketId } = seedShop()
    const [differentMarket] = database.seed('markets', [factory.market({ slug: 'elsewhere' })])
    const [source, target, last] = database.seed('businesses', [
      factory.business({ slug: 'duplicate', name: 'Garden Cafe', address: '42 Meadow Lane', market_id: marketId, source: 'osm', source_id: 'node/123' }),
      factory.business({ slug: 'canonical', name: 'Garden Café', address: '42 Meadow Lane', market_id: marketId }),
      factory.business({ slug: 'canonical-later', name: 'Garden Café Annex', market_id: marketId }),
      factory.business({ slug: 'distant', name: 'Garden Cafe', market_id: differentMarket }),
    ])
    const [buyer] = database.seed('customers', [{ name: 'Diner', email: 'fan@example.invalid', avatar: '' }])
    const [favorite, existingFavorite] = database.seed('favorites', [
      { business_id: source, customer_id: buyer, note: 'Lunch' },
      { business_id: target, customer_id: buyer, note: 'Dinner' },
    ])
    const [photo] = database.seed('business_photos', [{ business_id: source, url: '/garden.webp', credit: 'Garden Photo' }])
    const [review, unpublished] = database.seed('business_reviews', [
      { business_id: source, customer_id: buyer, rating: 5, body: 'Lovely lunch', helpful_count: 2 },
      { business_id: source, rating: 1, body: 'Moderated review', is_published: 0 },
      { business_id: target, rating: 3, body: 'Good dinner' },
    ])
    const path = '/admin/listings/duplicate/merge'
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }

    expect((await get(path)).status).toBe(401)
    expect((await get(path, merchant)).status).toBe(403)
    expect((await post(path, {}, merchant)).status).toBe(403)
    // The public demo operator curates the demo's own listings, and this is a real one.
    expect(await get(path, demo)).toMatchObject({ status: 403, body: { code: 'demo_scope' } })
    const preview = (await get(path + '?q=meadow', admin)).body.data
    expect(preview.canConfirm).toBe(true)
    expect(preview.source).toMatchObject({ name: 'Garden Cafe', address: '42 Meadow Lane', source: 'osm' })
    expect(preview.candidates.map((entry: { slug: string }) => entry.slug)).toEqual(['canonical'])
    expect((await get(path + '?q=garden', admin)).body.data.candidates.map((entry: { slug: string }) => entry.slug))
      .toEqual(['canonical', 'canonical-later'])

    const choice = { targetSlug: 'canonical', sourceRevision: preview.source.revision, targetRevision: preview.candidates[0].revision }
    expect((await post(path, choice, demo)).status).toBe(403)
    expect((await post(path, { ...choice, sourceRevision: 'old' }, admin)).status).toBe(409)
    const claim = await post('/businesses/duplicate/claim', { name: 'A Claimant', email: 'claimant@example.invalid' })
    expect(claim.status).toBe(200)
    expect((await post(path, choice, admin)).status).toBe(409)
    assertDatabaseCount('listing_merges', 0)
    expect((await post(`/claims/${claim.body.data.claimId}/rejected`, {}, admin)).status).toBe(200)
    expect(await post(path, choice, admin)).toMatchObject({ status: 200, body: { data: { targetSlug: 'canonical' } } })
    expect((await post(path, choice, admin)).status).toBe(200)
    assertDatabaseCount('listing_merges', 1)
    assertDatabaseHas('listing_merges', { source_business_id: source, target_business_id: target })
    assertDatabaseHas('businesses', { id: source, source: 'osm', source_id: 'node/123' })
    assertDatabaseHas('businesses', { id: target, rating_average: 4, rating_count: 2 })
    assertDatabaseHas('favorites', { id: favorite, business_id: target, note: 'Lunch' })
    assertDatabaseHas('favorites', { id: existingFavorite, business_id: target, note: 'Dinner' })
    assertDatabaseHas('business_photos', { id: photo, business_id: target, credit: 'Garden Photo' })
    assertDatabaseHas('business_reviews', { id: review, business_id: target, helpful_count: 2 })
    assertDatabaseHas('business_reviews', { id: unpublished, business_id: target, is_published: 0 })
    expect((await get('/businesses?q=Garden')).body.data.map((entry: { slug: string }) => entry.slug)).not.toContain('duplicate')
    expect((await get('/admin/listings?q=duplicate', admin)).body.data).toMatchObject([{ slug: 'duplicate', merged: true, hidden: true, mergeEligible: false }])
    expect((await post('/admin/listings/duplicate/restore', {}, admin)).status).toBe(422)
    expect((await get('/admin/listings/duplicate/details', admin)).status).toBe(404)
    expect((await post('/businesses/duplicate/claim', { name: 'Another Claimant', email: 'another@example.invalid' })).status).toBe(422)

    async function expectRedirect(destination: string) {
      const reply = await route.handleRequest(new Request('http://localhost/businesses/duplicate?source=shared'))
      expect(reply?.status).toBe(308)
      expect(reply?.headers.get('location')).toBe(`/api/businesses/${destination}?source=shared`)
    }
    await expectRedirect('canonical')

    const nextPath = '/admin/listings/canonical/merge'
    const next = (await get(nextPath + '?q=annex', admin)).body.data
    expect((await post(nextPath, {
      targetSlug: 'canonical-later',
      sourceRevision: next.source.revision,
      targetRevision: next.candidates[0].revision,
    }, admin)).status).toBe(200)
    assertDatabaseHas('listing_merges', { source_business_id: target, target_business_id: last })
    assertDatabaseHas('business_reviews', { id: review, business_id: last })
    await expectRedirect('canonical-later')
    expect((await post('/admin/listings/canonical-later/hide', {}, admin)).status).toBe(200)
    expect((await get('/businesses/duplicate')).status).toBe(404)
  })

  test('a listing with a menu cannot be merged even if its partner flag was cleared', async () => {
    const { marketId, businessId } = seedShop({ is_partner: 0 })
    database.seed('products', [factory.product({ name: 'Lunch', business_id: businessId })])
    database.seed('businesses', [factory.business({ slug: 'other-listing', name: 'Other Listing', market_id: marketId })])
    const headers = { authorization: `Bearer ${await signIn(['admin'])}` }
    const path = '/admin/listings/a-shop/merge'
    const { source, candidates } = (await get(path + '?q=other', headers)).body.data
    expect((await post(path, {
      targetSlug: candidates[0].slug,
      sourceRevision: source.revision,
      targetRevision: candidates[0].revision,
    }, headers)).status).toBe(422)
    assertDatabaseCount('listing_merges', 0)
  })
})
