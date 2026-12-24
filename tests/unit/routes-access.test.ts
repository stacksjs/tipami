import { describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { route } from '@stacksjs/router'
import { routeHarness } from '../support/route-harness'

/** Who may reach which route: the refusals for strangers, for people signed in without the right role, and for a POST that did not come from a page on this site. */

const { database, get, CSRF, post, postWithoutCsrf, seedShop, shopWithADish, signIn, read } = routeHarness()

describe('what is closed to a stranger', () => {
  /*
   * Every one of these gates on a viewer. A route that forgets is not a
   * failing test anywhere else in the suite - the action behind it assumes it
   * was allowed to run, because that is the router's job.
   *
   * 401 rather than 403 when nobody is signed in, because those are different
   * problems: one is answered by signing in and the other never is.
   */
  const closed: Array<[string, string]> = [
    ['GET', '/merchant/a-shop/board'],
    ['POST', '/merchant/orders/1/status'],
    ['POST', '/courier/stops/1/start'],
    ['POST', '/courier/1/ping'],
    ['POST', '/courier/1/pings'],
    ['GET', '/money/balances'],
    ['GET', '/money/business/1'],
    ['POST', '/money/business/1/payout'],
    ['GET', '/claims'],
    ['POST', '/claims/1/approve'],
    ['GET', '/manage/a-shop'],
    ['GET', '/manage/a-shop/codes'],
    ['GET', '/manage/a-shop/review-code'],
    ['GET', '/manage/a-shop/shares'],
    ['GET', '/manage/a-shop/dine-payments'],
    ['POST', '/manage/a-shop/dine-payments/1/refund'],
    ['POST', '/manage/a-shop/hours'],
    ['POST', '/manage/a-shop/fulfilment'],
    ['GET', '/admin/guards'],
    ['GET', '/admin/marketplace-overview'],
    ['GET', '/admin/listings'],
    ['GET', '/admin/listings/a-shop/details'],
    ['POST', '/admin/listings/a-shop/details'],
    ['GET', '/admin/courier-coverage'],
    ['GET', '/admin/delivery-issues'],
    ['POST', '/admin/restaurant-handovers/1/recover'],
    ['POST', '/admin/delivery-issues/1/retry'],
    ['POST', '/admin/delivery-issues/1/cancel'],
    ['POST', '/admin/delivery-issues/1/retry-refund'],
    ['GET', '/admin/unplaced-group-payments'],
    ['GET', '/admin/cancellation-payments'],
    ['GET', '/admin/cancellation-payments/by-order/1'],
    ['GET', '/admin/cancellation-payments/1/refund-evidence'],
    ['GET', '/admin/connect-transfer-balance'],
    ['GET', '/admin/destination-settlements'],
    ['POST', '/admin/destination-settlements/1/recheck'],
    ['GET', '/admin/wallet-transfers'],
    ['POST', '/admin/dine-refunds/1/settled'],
    ['GET', '/admin/payment-reversals'],
    ['POST', '/admin/payment-reversals/1/handled'],
    ['POST', '/admin/wallet-transfers/1/recheck'],
    ['GET', '/admin/farm-box-holds'],
    ['POST', '/admin/cancellation-payments/1/retry'],
    ['GET', '/admin/dine-refunds'],
    ['POST', '/admin/dine-refunds/1/recheck'],
    ['POST', '/admin/courier-coverage/1/1'],
    ['POST', '/admin/listings/a-shop/hide'],
  ]

  for (const [method, path] of closed) {
    test(`${method} ${path} turns away somebody who is not signed in`, async () => {
      seedShop()

      const { status } = method === 'GET' ? await get(path) : await post(path, {})

      expect(status).toBe(401)
    })
  }
})

describe('native CSRF token exchange', () => {
  test('seeds the first request and returns the same cookie to a client with a cookie jar', async () => {
    const request = () => new Request('https://localhost/csrf', { headers: { accept: 'application/json' } })
    const first = await route.handleRequest(request())
    const cookie = first.headers.get('set-cookie')?.split(';')[0] ?? ''

    expect(first.status).toBe(204)
    expect(first.headers.get('cache-control')).toBe('private, no-store')
    expect(cookie).toMatch(/^X-CSRF-Token=[a-f0-9]{64}$/)
    expect(first.headers.get('set-cookie')).toContain('; Secure')

    const { productId } = shopWithADish()
    const menu = await route.handleRequest(new Request('https://localhost/businesses/a-shop/menu', {
      headers: { accept: 'application/json' },
    }))
    const menuCookie = menu.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(menu.status).toBe(200)
    expect(menuCookie).toMatch(/^X-CSRF-Token=[a-f0-9]{64}$/)

    const seeded = request()
    seeded.headers.set('cookie', menuCookie)
    const second = await route.handleRequest(seeded)
    const resumedCookie = second.headers.get('set-cookie')?.split(';')[0] ?? ''

    expect(second.status).toBe(204)
    expect(resumedCookie).toBe(menuCookie)
    expect(await second.text()).toBe('')

    const quote = await post('/orders/quote', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 2 }],
    }, { 'cookie': resumedCookie, 'x-csrf-token': resumedCookie.slice('X-CSRF-Token='.length) })

    expect(quote).toMatchObject({ status: 200, body: { data: { subtotalCents: 2000 } } })
  })

  test('marks the cookie Secure when the HTTPS storefront forwards through an HTTP listener', async () => {
    const originalOrigin = config.app.url
    try {
      config.app.url = 'https://tipami.example.invalid'
      const result = await route.handleRequest(new Request('http://localhost/csrf'))

      expect(result.status).toBe(204)
      expect(result.headers.get('set-cookie')).toMatch(/; Secure$/)
    }
    finally {
      config.app.url = originalOrigin
    }
  })
})

describe('a POST from somewhere else', () => {
  /*
   * Without this, any site a customer happens to have open can place orders,
   * cancel memberships and hide listings in their name - the browser attaches
   * their cookies either way, and the only thing a cross-origin page cannot do
   * is read this origin's cookie to echo it back in a header.
   */
  test('is refused without the token, even on an open endpoint', async () => {
    const { status, body } = await postWithoutCsrf('/subscribe', { email: 'someone@example.invalid' })

    expect(status).toBe(403)
    expect(String(body.message)).toMatch(/CSRF/i)
  })

  test('is refused when the header does not match the cookie', async () => {
    // A header alone proves nothing: the point is that it equals a cookie only
    // a page on this origin could have read.
    const response = await route.handleRequest(new Request('http://localhost/subscribe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': 'one-value',
        'cookie': 'X-CSRF-Token=a-different-value',
      },
      body: JSON.stringify({ email: 'someone@example.invalid' }),
    }))

    expect(Number(response?.status)).toBe(403)
  })

  test('and writes nothing when it is refused', async () => {
    await postWithoutCsrf('/subscribe', { email: 'someone@example.invalid' })

    const rows = database.connection().query<{ n: number }, []>('SELECT COUNT(*) n FROM subscribers').get()

    expect(rows!.n).toBe(0)
  })
})

describe('routes that do not exist', () => {
  test('are a 404 rather than a crash', async () => {
    const { status } = await get('/not-a-route-at-all')

    expect(status).toBe(404)
  })
})

describe('who may reach what', () => {
  test('being signed in is not the same as being allowed', async () => {
    // 403, not 401: this person is known and still may not do it. Answering
    // 401 would send them to a sign-in page they are already past.
    seedShop()
    const token = await signIn()

    const { status, body } = await get('/admin/guards', { authorization: `Bearer ${token}` })

    expect(status).toBe(403)
    expect(body).toMatchObject({ code: 'forbidden', message: 'That is not yours to do.' })
  })

  test('and having the permission is', async () => {
    seedShop()
    const token = await signIn(['admin'])

    const { status, body } = await get('/admin/guards', { authorization: `Bearer ${token}` })

    expect(status).toBe(200)
    const { checkedGuardReport } = await import('../../resources/functions/demo-checks')
    expect(checkedGuardReport(body.data)).toBe(body.data)
    const results = body.data.results.slice()
    results[0] = { ...results[0], ok: false }
    expect(() => checkedGuardReport({ allPassed: true, results })).toThrow()
    expect(checkedGuardReport({ allPassed: false, results }).allPassed).toBe(false)
    results[0] = results[1]
    expect(() => checkedGuardReport({ ...body.data, results })).toThrow()
    expect(body.data.results).toHaveLength(6)
    expect(body.data.results.find((check: { key: string }) => check.key === 'payments'))
      .toMatchObject({ title: 'Sandbox payments only', detail: expect.any(String) })
  })

  test('a role that runs a restaurant does not run the site', async () => {
    // A merchant may manage their own business and nothing else. The
    // operations pages are a different role, and the check is per action
    // rather than per sign-in.
    seedShop()
    const token = await signIn(['merchant'])

    expect((await get('/admin/guards', { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await get('/admin/listings', { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await get('/money/balances', { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await post('/money/courier/1/payout', { amountCents: 200, currency: 'eur' }, { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await get('/admin/courier-coverage', { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await post('/admin/courier-coverage/1/1', { enabled: true }, { authorization: `Bearer ${token}` })).status).toBe(403)
  })

  test('a browser signed in by its HttpOnly cookie is recognized, and its writes still need the CSRF token', async () => {
    const token = await signIn([], 'cookie-session@example.invalid')
    const cookie = `auth-token=${encodeURIComponent(token)}`

    const account = await get('/account', { cookie })
    expect(account.body.data.user).toMatchObject({ email: 'cookie-session@example.invalid' })
    expect((await get('/me', { cookie })).status).toBe(200)

    const forged = await read(await route.handleRequest(new Request('http://localhost/account/link', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, 'x-visitor': 'a'.repeat(32) },
      body: '{}',
    })))
    expect(forged.status).toBeGreaterThanOrEqual(400)
    expect(forged.status).not.toBe(401)

    const linked = await post('/account/link', {}, { cookie: `${cookie}; X-CSRF-Token=${CSRF}`, 'x-visitor': 'a'.repeat(32) })
    expect(linked.status).toBe(200)

    // A stale bearer is not rescued by the cookie: the header is judged alone.
    expect((await get('/account', { cookie, authorization: 'Bearer not-a-token' })).body.data.user).toBeFalsy()
  })

  test('a made-up token is nobody', async () => {
    const { status } = await get('/admin/guards', { authorization: 'Bearer not-a-real-token' })

    expect(status).toBe(401)
  })

  test('managing a business you have no part in is refused', async () => {
    // The permission is not enough on its own: `canActOnBusiness` also checks
    // the team, which is what stops one restaurant editing another's menu.
    seedShop()
    const token = await signIn(['merchant'])

    expect((await get('/manage/a-shop', { authorization: `Bearer ${token}` })).status).toBe(403)
  })
})
