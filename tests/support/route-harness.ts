import { beforeAll, expect, setSystemTime, test } from 'bun:test'
import { route } from '@stacksjs/router'
import type { CourierVehicleType } from '../../app/Actions/Courier/vehicle-type'
import { viewerFor } from '../../app/Actions/Account/access'
import { merchantConnectAccess } from '../../app/Actions/Payment/merchant-connect'
import { factory, refreshDatabase } from './database'
import { loadApiRoutes } from './api-routes'

/**
 * The HTTP layer.
 *
 * The actions behind these routes have their own tests. This is the layer
 * above them, which nothing covered: whether a path reaches the handler that
 * was meant, whether a query string arrives as the argument it should,
 * whether a missing thing is a 404 rather than a 200 with nothing in it, and -
 * the part worth the most - whether a route that should be closed is closed.
 *
 * Real requests through the real router. `route.handleRequest` is the same
 * entry point the server uses, so path parameters, query parsing and the JSON
 * envelope are all exercised rather than described.
 *
 * The paths carry no `/api` prefix here because these routes do not: the
 * prefix is added when the API process mounts them.
 */

/**
 * Everything a route test file needs: a fresh database per test, every API
 * route registered, and the helpers that speak HTTP to them. Call it once at
 * the top of the file, as `refreshDatabase` is.
 */
export function routeHarness() {
  const database = refreshDatabase({ auth: true })

  beforeAll(async () => {
    await loadApiRoutes()
  })

  async function get(path: string, headers: Record<string, string> = {}): Promise<{ status: number, body: any }> {
    return read(await route.handleRequest(new Request(`http://localhost${path}`, { headers })))
  }

  /**
   * A POST carries a CSRF token, because every POST here is protected by one.
   *
   * Double-submit: the same value in the `X-CSRF-Token` cookie and the
   * `x-csrf-token` header. A browser will send the cookie automatically and only
   * a page on this origin can read it to set the header, which is what makes the
   * pair worth checking. Sent by default so that a test about who may do
   * something is answered by the permission check rather than by CSRF - and
   * there are tests below for the refusal itself.
   */
  const CSRF = 'test-csrf-token-0123456789abcdef'

  async function post(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number, body: any }> {
    return read(await route.handleRequest(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': CSRF,
        'cookie': `X-CSRF-Token=${CSRF}`,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })))
  }

  /** The same POST with nothing to prove it came from a page on this site. */
  async function postWithoutCsrf(path: string, body?: unknown): Promise<{ status: number, body: any }> {
    return read(await route.handleRequest(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })))
  }

  async function read(response: any): Promise<{ status: number, body: any }> {
    const text = await response?.text?.()

    try {
      return { status: Number(response?.status ?? 0), body: JSON.parse(String(text)) }
    }
    catch {
      return { status: Number(response?.status ?? 0), body: text }
    }
  }

  const rescuePickupDate = '2026-12-04'
  const rescueTestTime = new Date(`${rescuePickupDate}T15:00:00Z`)

  /**
   * A test whose answer depends on the date or the time of day, run at a fixed
   * instant so it passes or fails the same way at any hour it is run.
   */
  function testAt(at: Date, name: string, verify: () => Promise<void>, timeout?: number) {
    test(name, async () => {
      setSystemTime(at)
      try {
        await verify()
      }
      finally {
        setSystemTime()
      }
    }, timeout)
  }

  function rescueTest(name: string, verify: () => Promise<void>, timeout?: number) {
    testAt(rescueTestTime, name, verify, timeout)
  }

  /** A partner with a market, so prices and currencies resolve. */
  function seedShop(overrides: Record<string, unknown> = {}): { businessId: number, marketId: number } {
    const [marketId] = database.seed('markets', [factory.market()])
    const [businessId] = database.seed('businesses', [factory.business({
      slug: 'a-shop',
      name: 'A Shop',
      is_partner: 1,
      offers_pickup: 1,
      market_id: marketId,
      ...overrides,
    })])

    return { businessId, marketId }
  }
  function shopWithADish(shop: Record<string, unknown> = {}, product: Record<string, unknown> = {}): { businessId: number, productId: number } {
    const { businessId } = seedShop(shop)
    const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
    const [productId] = database.seed('products', [factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId, ...product })])

    return { businessId, productId }
  }

  /**
   * Somebody signed in, holding the roles named.
   *
   * Roles rather than permissions, because that is how the app grants: the
   * role names live in the database and the map from a role to what it may do
   * lives in `app/Permissions.ts`. Seeding a `role_permissions` row for a
   * made-up role name therefore grants nothing at all, which is a confusing
   * way to write a test that passes for the wrong reason.
   */
  async function signIn(roles: string[] = [], email = `user-${Math.random().toString(36).slice(2, 8)}@example.invalid`): Promise<string> {
    const [userId] = database.seed('users', [{
      name: 'A User',
      email,
      password: 'x',
      uuid: crypto.randomUUID(),
    }])

    database.seed('oauth_clients', [{
      name: 'Personal Access Client',
      secret: 'test',
      provider: 'users',
      redirect: '',
      personal_access_client: 1,
      password_client: 0,
      revoked: 0,
    }])

    for (const name of roles) {
      const role = database.connection().query<{ id: number }, [string]>("SELECT id FROM roles WHERE name = ? AND guard_name = 'web'").get(name)
      const roleId = role?.id ?? database.seed('roles', [{ name, guard_name: 'web', description: '' }])[0]

      database.seed('user_roles', [{ user_id: userId, role_id: roleId }])
    }

    const { createToken } = await import('@stacksjs/auth')
    const token: any = await createToken(userId, 'test', ['*'])

    return String(token?.plainTextToken ?? token?.plainText ?? token?.token ?? token)
  }

  async function connectedShop(market = 'los-angeles') {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const uuid = crypto.randomUUID()
    const { businessId, marketId } = seedShop({ uuid, team_id: teamId })
    database.connection().query('UPDATE markets SET slug = ? WHERE id = ?').run(market, marketId)
    const owner = { authorization: `Bearer ${await signIn(['merchant'], 'connect-owner@example.invalid')}` }
    const ownerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?')
      .get('connect-owner@example.invalid')!.id
    database.seed('team_members', [{ team_id: teamId, user_id: ownerId, role: 'owner', status: 'active' }])
    const merchant = await merchantConnectAccess(await viewerFor(ownerId), 'a-shop')
    expect(merchant?.canOnboard).toBe(true)
    return { owner, merchant: merchant!, businessId, teamId, uuid }
  }

  async function courierDeliveryFixture(status: 'active' | 'offline' = 'active') {
    const { businessId, marketId } = seedShop({ offers_delivery: 1 })
    const trackingToken = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), tracking_token: trackingToken, business_id: businessId, status: 'SHIPPED', total_amount: 2000,
      order_type: 'DELIVERY', currency: 'eur', delivery_address: '12 Main Street',
      delivery_latitude: 34.02, delivery_longitude: -118.49,
    }])
    const token = await signIn(['courier'])
    const user = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    const [courierId] = database.seed('couriers', [factory.courier({ user_id: user.id, status })])
    database.seed('courier_markets', [{ courier_id: courierId, market_id: marketId }])
    const earnings = [{ kind: 'delivery_fee', amount_cents: 350 }, { kind: 'tip', amount_cents: 100 }]
    database.seed('ledger_entries', earnings.map(entry => ({
      ...entry, uuid: crypto.randomUUID(), order_id: orderId, party_type: 'courier', party_id: 0, currency: 'eur',
    })))
    const { dispatchReadyDeliveries } = await import('../../app/Actions/Delivery/dispatch')
    await dispatchReadyDeliveries()
    return { businessId, marketId, orderId: orderId!, courierId: courierId!, trackingToken, token }
  }

  async function deliveryWithCourier(vehicleType?: CourierVehicleType) {
    const { businessId, marketId, orderId, courierId, trackingToken, token } = await courierDeliveryFixture()
    const headers = { authorization: `Bearer ${token}` }
    if (vehicleType)
      expect((await post(`/courier/${courierId}/vehicle`, { vehicleType }, headers)).status).toBe(200)

    const courierPath = `/courier/${courierId}/console`
    const statementPath = `/money/courier/${courierId}?currency=eur`
    const { body } = await get(courierPath, headers)
    expect((await post(`/delivery-offers/${body.data.offer.id}/respond`, { accept: true }, headers)).status).toBe(200)
    const { body: accepted } = await get(courierPath, headers)
    const pickup = `/courier/stops/${accepted.data.current.stopId}`
    const dropoff = `/courier/stops/${accepted.data.remaining[0].stopId}`
    const trackingPath = `/orders/track/${trackingToken}`
    const { delivery_route_id: routeId } = database.connection()
      .query<{ delivery_route_id: number }, [number]>('SELECT delivery_route_id FROM delivery_stops WHERE id = ?').get(accepted.data.current.stopId)!
    return { headers, trackingPath, businessId, marketId, orderId: orderId!, courierId: courierId!, courierPath, statementPath, pickup, dropoff, routeId, offerId: body.data.offer.id }
  }

  async function roadDelivery(vehicleType: CourierVehicleType, market: string) {
    const order = await deliveryWithCourier(vehicleType)
    const stopId = Number(order.pickup.split('/').at(-1))
    const connection = database.connection()
    connection.query('UPDATE markets SET slug = ? WHERE id = ?').run(market, order.marketId)
    connection.query('UPDATE delivery_stops SET latitude = ?, longitude = ? WHERE id = ?').run(34.019, -118.488, stopId)
    return { ...order, stopId, roadPath: `${order.trackingPath}/route` }
  }

  /**
   * A real kitchen and one the seed invented (`aster-and-ash`), each with a
   * buyer and an order in the given state, and the demo operator and an
   * administrator to look at them.
   */
  async function realAndDemoKitchens(order: Record<string, unknown> = {}) {
    const [marketId] = database.seed('markets', [factory.market()])
    const sides = {} as Record<'real' | 'demo', { businessId: number, customerId: number, orderId: number }>
    for (const [side, slug] of [['real', 'a-real-kitchen'], ['demo', 'aster-and-ash']] as const) {
      const [businessId] = database.seed('businesses', [factory.business({ slug, name: slug, is_partner: 1, market_id: marketId })])
      const [customerId] = database.seed('customers', [{ uuid: crypto.randomUUID(), name: `${side} buyer`, email: `${side}-buyer@example.invalid`, phone: '', avatar: '' }])
      const [orderId] = database.seed('orders', [{
        uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED', order_type: 'DELIVERY',
        total_amount: 1000, currency: 'eur', tracking_token: crypto.randomUUID().replaceAll('-', ''), ...order,
      }])
      sides[side] = { businessId: businessId!, customerId: customerId!, orderId: orderId! }
    }
    return {
      ...sides as Record<'real' | 'demo', { businessId: number, customerId: number, orderId: number }>,
      marketId: marketId!,
      demo: { ...sides.demo, headers: { authorization: `Bearer ${await signIn(['demo-operator'])}` } },
      admin: { authorization: `Bearer ${await signIn(['admin'])}` },
    }
  }

  /** For each side, a courier of that side, a failed delivery, a locked handover and an unstarted assignment. */
  async function deliveriesAtBothKitchens() {
    const kitchens = await realAndDemoKitchens({ status: 'SHIPPED' })
    const made = {} as Record<'real' | 'demo', { courierId: number, stopId: number, handoverOrderId: number, routeId: number, assignedOrderId: number }>
    for (const side of ['real', 'demo'] as const) {
      const { businessId, customerId, orderId } = kitchens[side]
      const [userId] = database.seed('users', [{ uuid: crypto.randomUUID(), name: `${side} rider`, email: side === 'demo' ? 'rider@tipami.test' : 'rider@example.com', password: 'x' }])
      const [courierId] = database.seed('couriers', [factory.courier({ name: `${side} rider`, user_id: userId })])
      database.seed('courier_markets', [{ courier_id: courierId, market_id: kitchens.marketId }])
      const route = (status: string) => ({
        uuid: crypto.randomUUID(), courier: `${side} rider`, courier_id: courierId, vehicle: 'Bike', stops: 2, delivery_time: 15,
        total_distance: 2, last_active: Date.now(), status,
      })
      const stop = (routeId: number, order: number, type: string, status: string) => ({
        uuid: crypto.randomUUID(), delivery_route_id: routeId, order_id: order, type, sequence: type === 'pickup' ? 1 : 2,
        address: '1 Main', latitude: 34.02, longitude: -118.49, status,
      })
      const [failedRoute, plannedRoute] = database.seed('delivery_routes', [route('completed'), route('planned')])
      const [, stopId] = database.seed('delivery_stops', [stop(failedRoute!, orderId, 'pickup', 'completed'), stop(failedRoute!, orderId, 'dropoff', 'failed')])
      const order = (extra: Record<string, unknown>) => ({
        uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, order_type: 'DELIVERY', total_amount: 1000,
        currency: 'eur', tracking_token: crypto.randomUUID().replaceAll('-', ''), ...extra,
      })
      const [handoverOrderId, assignedOrderId] = database.seed('orders', [
        order({ status: 'OUT_FOR_DELIVERY', merchant_delivery: 1, dropoff_pin_code: '0345', dropoff_pin_failures: 5 }),
        order({ status: 'SHIPPED', market_id: kitchens.marketId }),
      ])
      database.seed('delivery_stops', [stop(plannedRoute!, assignedOrderId!, 'pickup', 'pending'), stop(plannedRoute!, assignedOrderId!, 'dropoff', 'pending')])
      made[side] = { courierId: courierId!, stopId: stopId!, handoverOrderId: handoverOrderId!, routeId: plannedRoute!, assignedOrderId: assignedOrderId! }
    }
    return { ...kitchens, deliveries: made }
  }

  return { database, get, CSRF, post, postWithoutCsrf, rescuePickupDate, rescueTestTime, testAt, rescueTest, seedShop, shopWithADish, signIn, connectedShop, courierDeliveryFixture, deliveryWithCourier, roadDelivery, realAndDemoKitchens, deliveriesAtBothKitchens, read }
}
