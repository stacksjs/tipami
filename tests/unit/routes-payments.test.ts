import { describe, expect, spyOn, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { route } from '@stacksjs/router'
import { assertDatabaseCount, assertDatabaseHas, factory } from '../support/database'
import { routeHarness } from '../support/route-harness'

/** Refunds, payouts, statements and buyer payments through the router, with who may see and move what. */

const { database, get, post, seedShop, shopWithADish, signIn } = routeHarness()

describe('money over HTTP', () => {
  test('only a restaurant manager can request its share refund and operations can see its review', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId } = seedShop({ team_id: teamId, offers_dine_in: 1 })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const [otherTeamId] = database.seed('teams', [{ name: 'Another Shop', uuid: crypto.randomUUID() }])
    database.seed('businesses', [factory.business({ slug: 'another-shop', team_id: otherTeamId, is_partner: 1 })])
    const stranger = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const otherUser = database.connection().query<{ id: number }, []>('SELECT id FROM users ORDER BY id DESC LIMIT 1').get()!
    database.seed('team_members', [{ team_id: otherTeamId, user_id: otherUser.id, role: 'owner' }])
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }

    const [tableId] = database.seed('tables', [{ business_id: businessId, label: 'Garden', seats: 2, qr_token: crypto.randomUUID() }])
    const [tabId] = database.seed('tabs', [{
      business_id: businessId, table_id: tableId, uuid: crypto.randomUUID(), status: 'closed',
      total_cents: 1801, paid_cents: 1801, split_mode: 'even',
    }])
    const [shareId] = database.seed('dine_tab_shares', [{
      uuid: crypto.randomUUID(), tab_id: tabId, currency: 'usd', amount_cents: 901, share_number: 1,
      paid_at: 1700000000, stripe_checkout_id: 'cs_test_example', stripe_payment_id: 'pi_example',
    }])
    const restaurant = '/manage/a-shop/dine-payments'
    const refund = `${restaurant}/${shareId}/refund`
    expect((await get(restaurant, stranger)).status).toBe(403)
    expect((await post(refund, {}, stranger)).status).toBe(403)
    expect((await post(`/manage/another-shop/dine-payments/${shareId}/refund`, {}, stranger)).status).toBe(404)
    expect((await get(`${restaurant}?tab=wrong`, merchant)).status).toBe(422)
    expect((await get(`${restaurant}?tab=${Number(tabId) + 1}`, merchant)).body.data).toEqual([])
    const { status, body } = await get(`${restaurant}?tab=${tabId}`, merchant)
    expect(status).toBe(200)
    expect(body.data).toEqual([{
      id: shareId, tabId, shareNumber: 1, tableName: 'Garden', amountCents: 901, currency: 'usd',
      paidAt: 1700000000, refundState: null,
    }])

    // An incomplete legacy ledger must go to review before contacting Stripe.
    expect((await post(refund, { amountCents: 1 }, merchant)).body.data.state).toBe('review')
    assertDatabaseCount('dine_share_refunds', 1)
    assertDatabaseCount('jobs', 0)
    const queue = '/admin/dine-refunds'
    expect((await get(queue, merchant)).status).toBe(403)
    const [review] = (await get(queue, admin)).body.data
    expect(review).toMatchObject({ state: 'review', reason: 'ledger', amountCents: 901, businessName: 'A Shop' })
    expect((await post(`${queue}/${review.id}/recheck`, {}, merchant)).status).toBe(403)
    expect((await post(`${queue}/${review.id}/recheck`, {}, admin)).status).toBe(409)
  })

  test('a buyer sees the tender actually returned on a cancelled order', async () => {
    const { businessId } = seedShop()
    const email = 'cancelled-wallet-buyer@example.invalid'
    const buyer = { authorization: `Bearer ${await signIn(['customer'], email)}` }
    const stranger = { authorization: `Bearer ${await signIn(['customer'])}` }
    const { id: userId } = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!
    const [customer] = database.seed('customers', [{ name: 'Wallet buyer', email, avatar: '', user_id: userId }])
    const scenarios = ['wallet', 'mixed', 'card', 'uncaptured']
    const orders = database.seed('orders', scenarios.map(scenario => ({
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customer, status: 'CANCELLED', order_type: 'PICKUP',
      total_amount: 1000, currency: 'EUR', tracking_token: `cancelled-tender-${scenario}`,
    })))
    const cancellations = database.seed('delivery_cancellations', orders.map((order, index) => ({
      uuid: crypto.randomUUID(), order_id: order, source: 'kitchen', payment_state: index === 3 ? 'none' : 'refunded',
    })))
    const [credit] = database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: customer, amount_cents: 3000, currency: 'eur' }])
    database.seed('order_wallet_allocations', [0, 1, 3].map(index => ({
      order_id: orders[index], store_credit_id: credit, amount_cents: 1000, captured_at: index === 3 ? null : 1700000000,
      released_at: 1700000001,
    })))
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orders[2], transaction_id: 'pi_tracking_card_refunded', payment_provider: 'stripe',
      amount: 1000, refund_amount: 1000, currency: 'EUR', status: 'refunded', method: 'creditCard',
    }])
    database.seed('order_adjustments', [{
      uuid: crypto.randomUUID(), order_id: orders[1], kind: 'items', status: 'applied', amount_cents: 300,
      payment_reference: 'pi_tracking_adjustment_refunded', payload: JSON.stringify({ refund: { cents: 300, cancellation: cancellations[1] } }),
    }])

    const tracking = '/orders/track/cancelled-tender-'
    const expected = [
      { walletRestored: true, cardRefunded: false }, { walletRestored: true, cardRefunded: true },
      { walletRestored: false, cardRefunded: true }, { walletRestored: false, cardRefunded: false },
    ]
    for (const [index, scenario] of scenarios.entries()) {
      const { status, body } = await get(tracking + scenario, buyer)
      expect(status).toBe(200)
      expect(body.data.cancellationRefund).toEqual(expected[index])
    }
    expect((await get(tracking + 'mixed')).body.data.cancellationRefund).toBeNull()
    expect((await get(tracking + 'mixed', stranger)).body.data.cancellationRefund).toBeNull()

    const operations = { authorization: `Bearer ${await signIn(['admin'])}` }
    const cancellationQueue = '/admin/cancellation-payments'
    const groups = '/admin/unplaced-group-payments'
    expect((await get(groups, buyer)).status).toBe(403)
    const groupResponse = await route.handleRequest(new Request(`http://localhost${groups}`, { headers: operations }))
    expect(groupResponse.status).toBe(200)
    expect(groupResponse.headers.get('cache-control')).toBe('private, no-store')
    expect((await groupResponse.json()).data).toEqual([])
    const lookup = `${cancellationQueue}/by-order`
    expect((await get(`${lookup}/${orders[1]}`, buyer)).status).toBe(403)
    expect((await get(`${lookup}/0`, operations)).status).toBe(404)
    expect((await get(cancellationQueue, operations)).body.data).toEqual([])
    expect((await get('/admin/marketplace-overview', operations)).body.data.paymentReview).toBe(0)
    for (const [index, orderId] of orders.entries()) {
      const response = await route.handleRequest(new Request(`http://localhost${lookup}/${orderId}`, { headers: operations }))
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect((await response.json()).data).toMatchObject({
        orderId,
        paymentState: index === 3 ? 'none' : 'refunded',
        reviewReason: null,
        reviewDetail: null,
        refund: index === 3 ? null : expected[index],
      })
    }
  })

  test('kitchen cancellation reverses the order once and operations can recheck the card payment', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId, productId } = shopWithADish({ team_id: teamId })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const stranger = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }

    const placed = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] })
    expect(placed.status).toBe(201)
    const { orderId, trackingToken, pricing } = placed.body.data
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, transaction_id: 'pi_kitchen_test', payment_provider: 'stripe',
      amount: pricing.totalCents, currency: 'USD', status: 'succeeded', method: 'creditCard',
    }])
    const path = `/merchant/orders/${orderId}/status`
    const cancellation = { status: 'CANCELLED' }
    expect((await post(path, cancellation, stranger)).status).toBe(403)
    expect((await get('/merchant/a-shop/board', merchant)).body.data.active).toMatchObject([{ id: orderId, canCancel: true }])

    const attempts = await Promise.all([post(path, cancellation, merchant), post(path, cancellation, merchant)])
    expect(attempts.map(result => result.status)).toEqual([200, 200])
    const { id } = database.connection().query<{ id: number }, []>('SELECT id FROM delivery_cancellations').get()!
    assertDatabaseHas('delivery_cancellations', { id, order_id: orderId, user_id: userId, source: 'kitchen', delivery_stop_id: null, payment_state: 'pending' })
    const board = (await get('/merchant/a-shop/board', merchant)).body.data
    expect(board.active).toEqual([])
    expect(board.completed).toMatchObject([{ id: orderId, canCancel: false, cancellationPayment: 'pending' }])
    expect(board.today).toMatchObject({ grossCents: 0, netCents: 0 })
    expect((await get(`/orders/track/${trackingToken}`)).body.data).toMatchObject({ status: 'CANCELLED', cancellationPayment: 'pending' })
    expect((await get(`/money/business/${businessId}`, merchant)).body.data.outstandingCents).toBe(0)
    expect(database.connection().query(
      "SELECT SUM(amount_cents) AS cents FROM ledger_entries WHERE order_id = ?",
    ).get(orderId)).toEqual({ cents: 0 })

    const queuePath = '/admin/cancellation-payments'
    expect((await get(queuePath, merchant)).status).toBe(403)
    const evidencePath = queuePath + '/' + id + '/refund-evidence'
    expect((await get(evidencePath, merchant)).status).toBe(403)
    expect((await get(evidencePath, admin)).status).toBe(404)
    expect((await get('/admin/connect-transfer-balance', merchant)).status).toBe(403)
    expect((await get('/admin/connect-transfer-balance', admin)).body.data).toEqual({ state: 'disabled' })
    expect((await get('/admin/destination-settlements', merchant)).status).toBe(403)
    expect((await post('/admin/destination-settlements/1/recheck', {}, merchant)).status).toBe(403)
    const capturedQueue = await route.handleRequest(new Request('http://localhost/admin/destination-settlements', { headers: admin }))
    expect(capturedQueue.status).toBe(200)
    expect(capturedQueue.headers.get('cache-control')).toBe('private, no-store')
    expect((await capturedQueue.json()).data).toEqual([])
    expect((await post('/admin/destination-settlements/1/recheck', {}, admin)).status).toBe(404)
    expect((await get('/admin/wallet-transfers', merchant)).status).toBe(403)
    expect((await post('/admin/wallet-transfers/1/recheck', {}, merchant)).status).toBe(403)
    const walletQueue = await get('/admin/wallet-transfers', admin)
    expect(walletQueue.status).toBe(200)
    expect(walletQueue.body.data).toEqual([])
    expect((await post('/admin/wallet-transfers/1/recheck', {}, admin)).status).toBe(409)
    expect((await post(`${queuePath}/${id}/retry`, {}, merchant)).status).toBe(403)
    expect((await get(queuePath, admin)).body.data).toMatchObject([{ id, orderId, source: 'kitchen', paymentState: 'pending', businessName: 'A Shop' }])
    expect((await get('/admin/marketplace-overview', admin)).body.data.paymentReview).toBe(1)
    const { reconcileOrderCancellation } = await import('../../app/Actions/Order/refund')
    await reconcileOrderCancellation(id, 0, async () => null)
    expect((await get(queuePath, admin)).body.data).toMatchObject([{ id, paymentState: 'review' }])
    expect((await get('/admin/marketplace-overview', admin)).body.data.paymentReview).toBe(1)
    const evidence = await get(evidencePath, admin)
    expect(evidence.status).toBe(200)
    expect(evidence.body.data).toEqual({ state: 'unavailable' })
    const retries = await Promise.all([post(`${queuePath}/${id}/retry`, {}, admin), post(`${queuePath}/${id}/retry`, {}, admin)])
    expect(retries.map(result => result.status)).toEqual([200, 200])
    expect(database.connection().query("SELECT COUNT(*) AS count FROM jobs WHERE queue = 'delivery-refunds'").get()).toEqual({ count: 2 })
  })

  test('only operations can record a currency-selected business payout and retry it safely', async () => {
    const [businessId] = database.seed('businesses', [factory.business()])
    database.seed('ledger_entries', ['eur', 'usd'].map(currency => ({
      uuid: crypto.randomUUID(),
      party_type: 'business',
      party_id: businessId,
      kind: 'delivery_fee',
      currency,
      amount_cents: currency === 'eur' ? 550 : 400,
    })))
    const token = await signIn(['admin'])
    const headers = { authorization: `Bearer ${token}` }
    const statementPath = `/money/business/${businessId}`
    const payoutPath = `${statementPath}/payout`
    const requestId = crypto.randomUUID()

    expect((await get(statementPath + '?currency=EUR', headers)).body.data).toMatchObject({ currency: 'eur', currencies: ['eur', 'usd'], outstandingCents: 550 })
    expect((await get(statementPath + '?currency=gbp', headers)).status).toBe(404)
    expect((await post(payoutPath, { amountCents: 500 }, headers)).status).toBe(422)
    expect((await post(payoutPath, { amountCents: 500, currency: 'usd' }, headers)).status).toBe(422)
    expect((await post(payoutPath, { amountCents: '550', currency: 'eur' }, headers)).status).toBe(422)
    expect((await post(payoutPath, { amountCents: 550, currency: 'eur', requestId }, headers)).body.data)
      .toEqual({ currency: 'eur', paidCents: 550 })
    expect((await post(payoutPath, { amountCents: 550, currency: 'eur', requestId }, headers)).status).toBe(200)
    expect((await post(payoutPath, { amountCents: 550, currency: 'usd', requestId }, headers)).status).toBe(409)
    expect((await get(statementPath + '?currency=eur', headers)).body.data.outstandingCents).toBe(0)
    expect((await get(statementPath + '?currency=usd', headers)).body.data.outstandingCents).toBe(400)
  })

  test('refuses to record a courier settlement when Stripe is unavailable', async () => {
    const [courierId] = database.seed('couriers', [factory.courier()])
    database.seed('ledger_entries', [{
      uuid: crypto.randomUUID(), party_type: 'courier', party_id: courierId,
      kind: 'delivery_fee', currency: 'eur', amount_cents: 550,
    }])
    const token = await signIn(['admin'])
    const headers = { authorization: `Bearer ${token}` }
    const path = `/money/courier/${courierId}`
    const before = await get(path + '?currency=eur', headers)
    expect((await post(path + '/payout', { amountCents: 550, currency: 'eur', requestId: crypto.randomUUID() }, headers)).status).toBe(422)
    expect((await get(path + '?currency=eur', headers)).body.data).toEqual(before.body.data)
  })

  test('only a statement viewer can use its cursor, and pages stay scoped to the selected currency', async () => {
    const token = await signIn(['courier'], 'pager@example.invalid')
    const user = database.connection().query<{ id: number }, []>("SELECT id FROM users WHERE email = 'pager@example.invalid'").get()!
    const [courierId, otherCourierId] = database.seed('couriers', [factory.courier({ user_id: user.id }), factory.courier()])
    database.seed('ledger_entries', Array.from({ length: 53 }, (_, index) => ({
      uuid: crypto.randomUUID(), party_type: 'courier', party_id: courierId, kind: 'delivery_fee',
      currency: index === 0 ? 'eur' : 'usd', amount_cents: index + 1,
    })))

    const statementPath = `/money/courier/${courierId}`
    const headers = { authorization: `Bearer ${token}` }
    const first = await get(statementPath + '?currency=USD', headers)
    expect(first.status).toBe(200)
    expect(first.body.data.lines).toHaveLength(50)
    expect(first.body.data.nextCursor).toMatch(/^[1-9]\d*$/)

    const before = first.body.data.nextCursor
    const next = await get(statementPath + `?currency=usd&before=${before}`, headers)
    expect(next.status).toBe(200)
    expect(next.body.data.outstandingCents).toBe(first.body.data.outstandingCents)
    expect(next.body.data.lines.map((line: { amountCents: number }) => line.amountCents)).toEqual([3, 2])
    expect(next.body.data.nextCursor).toBeNull()
    expect((await get(statementPath + '?currency=EUR', headers)).body.data).toMatchObject({ currency: 'eur', lines: [{ amountCents: 1 }], nextCursor: null })
    for (const invalid of ['', '0', '-1', '1.1', '9007199254740992', 'yesterday'])
      expect((await get(statementPath + `?currency=usd&before=${invalid}`, headers)).status).toBe(422)
    expect((await get(statementPath + `?before=${before}`, headers)).status).toBe(422)
    expect((await get(`/money/courier/${otherCourierId}?currency=usd&before=${before}`, headers)).status).toBe(403)
    expect((await get(statementPath + `?currency=usd&before=${before}`)).status).toBe(401)
  })

  test('history offers independent payments only on the buyer’s eligible orders', async () => {
    const { businessId, productId } = shopWithADish()
    const visitor = { 'x-visitor': 'repeatorderbuyer123456' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const stripe = config.payment.stripe!
    const previous = { secretKey: stripe.secretKey, publishableKey: stripe.publishableKey }
    Object.assign(stripe, { secretKey: 'sk_test_order_history', publishableKey: 'pk_test_order_history' })

    try {
      const first = (await post('/orders', order, visitor)).body.data.orderId
      const second = (await post('/orders', order, visitor)).body.data.orderId
      database.seed('payments', [{
        order_id: first, transaction_id: 'pi_first_order', payment_provider: 'stripe', status: 'pending', amount: 1100, method: 'creditCard',
      }])
      const buyerHistory = await get('/orders/mine', visitor)
      expect(buyerHistory.body.data.map(({ id, canPay }: { id: number, canPay: boolean }) => [id, canPay]))
        .toEqual([[second, true], [first, true]])
      expect(JSON.stringify(buyerHistory.body)).not.toContain('pi_first_order')
      expect((await get('/orders/mine', { 'x-visitor': 'repeatorderstranger1234' })).body.data).toEqual([])
      expect((await post(`/payment/${first}/intent`, {}, { 'x-visitor': 'repeatorderstranger1234' })).status).toBe(404)

      database.connection().query('UPDATE payments SET status = ? WHERE order_id = ?').run('succeeded', first)
      database.connection().query('UPDATE orders SET status = ? WHERE id = ?').run('CANCELLED', second)
      expect((await get('/orders/mine', visitor)).body.data.map(({ canPay }: { canPay: boolean }) => canPay)).toEqual([false, false])

      database.connection().query('UPDATE businesses SET offers_dine_in = 1 WHERE id = ?').run(businessId)
      const code = crypto.randomUUID().replaceAll('-', '')
      database.seed('tables', [{ uuid: crypto.randomUUID(), business_id: businessId, label: 'Table 3', seats: 3, qr_token: code, is_active: 1 }])
      const opened = (await get(`/table-sessions/${code}`)).body.data
      const tabId = opened.tab.id
      const atTable = { ...visitor, 'x-tab-secret': String(opened.joinSecret) }
      const round = { ...order, fulfilment: 'dine_in', tableCode: code, tabId }
      const firstRequest = { ...round, placementKey: crypto.randomUUID() }
      const firstRound = (await post('/orders', firstRequest, atTable)).body.data.orderId
      expect(await post('/orders', firstRequest, atTable)).toMatchObject({ status: 200, body: { data: { orderId: firstRound } } })
      const secondRound = (await post('/orders', { ...round, placementKey: crypto.randomUUID() }, atTable)).body.data.orderId
      const tab = (await get(`/table-sessions/${code}`, atTable)).body.data
      expect(tab.rounds.map(({ orderId }: { orderId: number }) => orderId)).toEqual([firstRound, secondRound])
      expect((await get('/orders/mine', visitor)).body.data.slice(0, 2)).toMatchObject([
        { id: secondRound, canPay: false }, { id: firstRound, canPay: false },
      ])
    }
    finally {
      Object.assign(stripe, previous)
    }
  })

  test('native browser payment grants authorize one order without sharing the buyer session', async () => {
    const { productId } = shopWithADish()
    const buyer = { 'x-visitor': 'nativepaymentbuyer1234' }
    const stranger = { 'x-visitor': 'nativepaymentother1234' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const originalStripe = config.payment.stripe
    const originalKey = config.app.key
    config.payment.stripe = { ...originalStripe, secretKey: 'sk_test_nativefixture', publishableKey: 'pk_test_nativefixture' }
    config.app.key = 'native-payment-test-signing-key'
    const info = spyOn(log, 'info').mockImplementation(async () => {})
    try {
      const first = (await post('/orders', order, buyer)).body.data.orderId
      const second = (await post('/orders', order, buyer)).body.data.orderId
      const path = `/payment/${first}/native`
      expect(await post(path, {}, stranger)).toMatchObject({ status: 404 })
      const issued = await post(path, {}, buyer)
      expect(issued).toMatchObject({ status: 200, body: { data: { state: 'payment' } } })
      const token: string = issued.body.data.path.split('#')[1]
      expect(token).toBeTruthy()
      expect(Buffer.from(token.split('.')[0]!, 'base64url').toString()).not.toContain(buyer['x-visitor'])

      // Drop the provider keys so we can observe authorization without a Stripe request.
      config.payment.stripe = { ...originalStripe, secretKey: '', publishableKey: '' }
      expect(await post('/payment/native/intent', { token })).toMatchObject({
        status: 200, body: { data: { configured: false, reason: 'No payment provider is configured.' } },
      })
      expect(await post('/payment/native/intent', { token: 'wrong' + token })).toMatchObject({ status: 404 })
      const transactionId = 'pi_nativesecond'
      database.seed('payments', [{ order_id: second, transaction_id: transactionId, payment_provider: 'stripe', status: 'pending', amount: 1100, method: 'creditCard' }])
      expect(await post('/payment/native/confirm', { token, transactionId })).toMatchObject({ status: 404 })

      for (const confirmationStatus of ['transport', 503, 200, 'provider', token, -1, 700, { token }]) {
        expect(await post('/payment/native/intent', { token, confirmationStatus })).toMatchObject({
          status: 200, body: { data: { configured: false } },
        })
      }
      const events = info.mock.calls.filter(([message]) => message === 'Native payment response')
      const lookup = { orderId: first, subject: 'order', step: 'intent', status: 200, outcome: 'unavailable' }
      expect(events.map(call => call.slice(1))).toEqual([
        [lookup],
        [{ orderId: first, subject: 'order', step: 'confirm', status: 404, outcome: 'rejected' }],
        ...['transport', 503, 200, 'provider'].map(browserConfirmation => [{ ...lookup, browserConfirmation }]),
        [lookup], [lookup], [lookup], [lookup],
      ])
      const demo = (await post('/orders', order, buyer)).body.data.orderId
      expect(await post(`/payment/${demo}/native`, {}, buyer)).toMatchObject({ status: 200, body: { data: { state: 'complete' } } })
    }
    finally {
      info.mockRestore()
      config.payment.stripe = originalStripe
      config.app.key = originalKey
    }
  })

  test('payment follows the buyer across sign-in and uses the same private boundary for confirmation', async () => {
    const { productId } = shopWithADish()
    const guest = { 'x-visitor': 'paymentguestbrowser1234' }
    const secondBrowser = { 'x-visitor': 'paymentotherbrowser1234' }
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const stranger = { authorization: `Bearer ${await signIn()}` }
    const order = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }, guest)
    expect(order.status).toBe(201)
    const { orderId } = order.body.data
    const transactionId = 'pi_closed_test'
    database.seed('payments', [{
      order_id: orderId, transaction_id: transactionId, payment_provider: 'stripe', status: 'refunded', amount: 1500, method: 'creditCard',
    }])
    const intent = `/payment/${orderId}/intent`
    const confirm = '/payment/confirm'

    for (const headers of [{}, secondBrowser, stranger]) {
      expect(await post(intent, {}, headers)).toMatchObject({ status: 404, body: { message: 'No such payment.' } })
      expect(await post(confirm, { transactionId }, headers)).toMatchObject({ status: 404, body: { message: 'No such payment.' } })
    }

    expect((await post(intent, {}, guest)).body.data).toMatchObject({ configured: false, publishableKey: '' })
    expect((await post(confirm, { transactionId, orderId: orderId + 1 }, guest)).status).toBe(404)
    expect((await post(confirm, { transactionId, orderId }, guest)).status).toBe(409)
    expect((await post(confirm, { transactionId }, guest)).status).toBe(409)
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await post(intent, {}, guest)).status).toBe(404)
    expect((await post(confirm, { transactionId }, guest)).status).toBe(404)
    expect((await post(intent, {}, buyer)).body.data).toMatchObject({ configured: false, publishableKey: '' })
    expect((await post(confirm, { transactionId }, buyer)).status).toBe(409)
    assertDatabaseHas('payments', { order_id: orderId, status: 'refunded', transaction_id: transactionId })
  })
})
