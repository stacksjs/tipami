import type { NativeCraft } from '@stacksjs/stx/native'
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { waitFor } from '@stacksjs/stx/native/testing'
import { notifyKitchenOrder, setPushTransportForTests } from '../../app/Actions/Notify/dispatch'
import { SESSION_SNAPSHOT } from '../../resources/functions/native-api'
import { nativeOrderAlerts, runNativeOrderAlerts } from '../../resources/functions/native-order-alerts'
import { factory } from '../support/database'
import { mountNativeScreen } from '../support/native-screen'
import { routeHarness } from '../support/route-harness'

/**
 * A phone signing up for its owner's orders and for a kitchen's, over the real
 * routes: when it asks, whose it is, and how it is taken back.
 */

const { database, post, signIn, connectedShop } = routeHarness()
const origin = 'https://tipami.example.invalid'

afterEach(() => setPushTransportForTests(null))

const devices = () => database.connection()
  .query<{ uuid: string, user_id: number | null, customer_id: number | null, kitchens: string, courier_id: number | null, token: string, locale: string, active: number }, []>(`
    SELECT *, (SELECT COALESCE(json_group_array(business_id), '[]') FROM push_device_kitchens WHERE push_device_id = push_devices.id) AS kitchens
    FROM push_devices ORDER BY id
  `)
  .all()
  .map(device => ({ ...device, kitchens: (JSON.parse(device.kitchens) as number[]).sort((a, b) => a - b) }))
const userId = (email: string) => database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!.id

/** One phone: its storage, its notification permission and its push token. */
function phone() {
  const storage = new Map<string, unknown>()
  const state = { permission: 'notDetermined', asked: 0, token: 'first-phone-token-0123456789', online: true, language: 'en', opened: [] as string[] }
  const listeners = { token: [] as Array<(token: string) => void>, state: [] as Array<(state: string) => void>, snapshot: [] as Array<(name: string) => void> }
  const on = <T>(list: T[]) => (listener: T) => {
    list.push(listener)
    return () => list.splice(list.indexOf(listener), 1)
  }
  const host = {
    platform: 'ios',
    capabilities: { storageSetIfAbsent: true, storageCompareAndSet: true },
    crypto: { randomUUID: async () => crypto.randomUUID().toUpperCase() },
    snapshots: { get: () => state.language, onChange: on(listeners.snapshot) },
    lifecycle: { onStateChange: on(listeners.state) },
    navigation: { open: async (path: string) => { state.opened.push(path) } },
    storage: {
      get: async (key: string) => storage.get(key) ?? null,
      async setIfAbsent(key: string, value: unknown) {
        if (storage.has(key))
          return false
        storage.set(key, value)
        return true
      },
      async compareAndSet(key: string, previous: unknown, value: unknown) {
        if (JSON.stringify(storage.get(key)) !== JSON.stringify(previous))
          return false
        storage.set(key, value)
        return true
      },
    },
    push: {
      getPermissionStatus: async () => state.permission,
      async requestPermission() {
        if (state.permission === 'notDetermined') {
          state.asked++
          state.permission = 'granted'
        }
        return state.permission
      },
      register: async () => state.token,
      onToken: on(listeners.token),
    },
  } as unknown as NativeCraft
  const as = (scope: string, headers: Record<string, string>) => ({
    scope,
    current: async () => true,
    async send(path: string, _method?: string, body?: unknown) {
      if (!state.online)
        throw new Error('Offline')
      const result = await post(path.replace(/^\/api/, ''), body, headers)
      return { ...result, ok: result.status === 200 } as any
    },
  })
  return { host, state, listeners, as, alerts: nativeOrderAlerts(host, origin) }
}

const guest = { 'x-visitor': 'guestalertfixture123' }

describe('order alerts on a phone', () => {
  test('a buyer is asked when they follow an order, and not again', async () => {
    const { alerts, state, as } = phone()
    const buyer = as('guest:one', guest)
    await alerts.refresh(buyer)
    expect(state.asked).toBe(0)

    expect(await alerts.enable(buyer, { orders: true })).toBe(true)
    expect(await alerts.enable(buyer, { orders: true })).toBe(true)
    expect(state.asked).toBe(1)
    expect(devices()).toMatchObject([{ token: state.token, user_id: null, kitchens: [], active: 1 }])
    expect(devices()[0]!.customer_id).toBeGreaterThan(0)
  })

  test('nothing is signed up without permission', async () => {
    const { alerts, state, as } = phone()
    state.permission = 'denied'
    expect(await alerts.enable(as('guest:one', guest), { orders: true })).toBe(false)
    expect(await alerts.read()).toBeNull()
    expect(devices()).toEqual([])
  })

  test('a changed token or language is sent again to the same sign-up', async () => {
    const { alerts, state, as } = phone()
    const buyer = as('guest:one', guest)
    await alerts.enable(buyer, { orders: true })
    state.token = 'second-phone-token-0123456789'
    state.language = 'de'
    await alerts.refresh(buyer, state.token)
    expect(devices()).toMatchObject([{ token: state.token, locale: 'de', active: 1 }])
  })

  test('a guest who signs in goes on hearing about their orders as themselves', async () => {
    const { alerts, as } = phone()
    await alerts.enable(as('guest:one', guest), { orders: true })
    const headers = { ...guest, authorization: `Bearer ${await signIn([], 'buyer@example.invalid')}` }
    await alerts.refresh(as('session:buyer', headers))
    expect(devices()).toMatchObject([{ user_id: userId('buyer@example.invalid'), active: 1 }])
  })

  test('signed out with no signal, it is taken back later, whoever is there', async () => {
    const { alerts, state, as } = phone()
    const first = { authorization: `Bearer ${await signIn([], 'first@example.invalid')}` }
    const second = { authorization: `Bearer ${await signIn([], 'second@example.invalid')}` }
    await alerts.enable(as('session:first', first), { orders: true })

    state.online = false
    await expect(alerts.refresh(as('guest:one', guest))).rejects.toThrow('Offline')
    expect(await alerts.read()).toMatchObject({ phase: 'stopping' })
    expect(devices()[0]!.active).toBe(1)

    state.online = true
    await alerts.enable(as('session:second', second), { orders: true })
    expect(devices().filter(device => device.active)).toMatchObject([{ user_id: userId('second@example.invalid'), token: state.token }])
  })

  test('a kitchen rings on the phones of those who may work its board, for as long as they may', async () => {
    const { owner, businessId } = await connectedShop()
    const { alerts, state, as } = phone()
    const operator = as('session:owner', owner)
    expect(await alerts.enable(operator, { kitchen: { id: businessId, slug: 'a-shop' } })).toBe(true)
    // The kitchen's tablet does not hear what its operator ordered for dinner.
    expect(devices()).toMatchObject([{ kitchens: [businessId], customer_id: null, active: 1 }])

    const rung: string[] = []
    setPushTransportForTests(async (device) => {
      rung.push(device.token)
      return { delivered: true }
    })
    const order = { orderId: 7, orderType: 'PICKUP', itemCount: 1 }
    expect(await notifyKitchenOrder(businessId, order)).toEqual({ sent: 1, failed: 0 })
    expect(rung).toEqual([state.token])

    // Off the team: quiet at once, and signed out the next time the phone checks in.
    database.connection().run('UPDATE team_members SET status = \'suspended\'')
    expect(await notifyKitchenOrder(businessId, order)).toEqual({ sent: 0, failed: 0 })
    await alerts.refresh(operator)
    expect(await alerts.read()).toBeNull()
    expect(devices()).toMatchObject([{ kitchens: [], active: 0 }])
  })

  test('an operator who also orders keeps both on one phone, and only loses the kitchen', async () => {
    const { owner, businessId } = await connectedShop()
    const { alerts, as } = phone()
    const operator = as('session:owner', owner)
    await alerts.enable(operator, { kitchen: { id: businessId, slug: 'a-shop' } })
    await alerts.enable(operator, { orders: true })
    expect(devices()).toMatchObject([{ kitchens: [businessId], active: 1 }])
    expect(devices()[0]!.customer_id).toBeGreaterThan(0)

    database.connection().run('UPDATE team_members SET status = \'suspended\'')
    await alerts.refresh(operator)
    expect(await alerts.read()).toMatchObject({ kitchens: [], orders: true, phase: 'on' })
    expect(devices()).toMatchObject([{ kitchens: [], active: 1 }])
  })

  test('somebody with two restaurants hears both on one phone, and loses only the one they leave', async () => {
    const { owner, businessId } = await connectedShop()
    const [team] = database.seed('teams', [{ name: 'Second place' }])
    const { user_id } = database.connection().query<{ user_id: number }, []>('SELECT user_id FROM team_members').get()!
    database.seed('team_members', [{ uuid: crypto.randomUUID(), team_id: team, user_id, role: 'owner', status: 'active' }])
    const { market_id } = database.connection().query<{ market_id: number }, [number]>('SELECT market_id FROM businesses WHERE id = ?').get(businessId)!
    const [second] = database.seed('businesses', [factory.business({ market_id, team_id: team, is_partner: 1, slug: 'b-shop' })])
    const { alerts, as } = phone()
    const operator = as('session:owner', owner)
    await alerts.enable(operator, { kitchen: { id: businessId, slug: 'a-shop' } })
    await alerts.enable(operator, { kitchen: { id: second!, slug: 'b-shop' } })
    expect(devices()).toMatchObject([{ kitchens: [businessId, second!], active: 1 }])
    setPushTransportForTests(async () => ({ delivered: true }))
    const order = { orderId: 7, orderType: 'PICKUP', itemCount: 1 }
    expect(await notifyKitchenOrder(businessId, order)).toEqual({ sent: 1, failed: 0 })
    expect(await notifyKitchenOrder(second!, order)).toEqual({ sent: 1, failed: 0 })

    database.connection().run('UPDATE team_members SET status = \'suspended\' WHERE team_id = ?', [team!])
    await alerts.refresh(operator)
    expect(await alerts.read()).toMatchObject({ kitchens: [{ slug: 'a-shop' }], phase: 'on' })
    expect(devices()).toMatchObject([{ kitchens: [businessId], active: 1 }])
  })

  test('somebody who may not work a board cannot sign up for it', async () => {
    const { businessId } = await connectedShop()
    const { alerts, as } = phone()
    const stranger = { authorization: `Bearer ${await signIn(['merchant'])}` }
    await alerts.enable(as('session:stranger', stranger), { kitchen: { id: businessId, slug: 'a-shop' } })
    expect(await alerts.read()).toBeNull()
    expect(devices().filter(device => device.active)).toEqual([])
  })

  test('a courier\'s offers and their own orders share the phone, whichever came first', async () => {
    const headers = { authorization: `Bearer ${await signIn(['courier'], 'rider@example.invalid')}` }
    const [courierId] = database.seed('couriers', [factory.courier({ user_id: userId('rider@example.invalid') })])
    const { alerts, state, as } = phone()
    const rider = as('session:rider', headers)
    await alerts.enable(rider, { orders: true })
    const customerId = devices()[0]!.customer_id

    const offers = { deviceId: crypto.randomUUID(), token: state.token, platform: 'ios', locale: 'en' }
    expect((await post(`/courier/${courierId}/offer-notifications`, offers, headers)).status).toBe(200)
    const live = () => devices().filter(device => device.active)
    expect(live()).toMatchObject([{ uuid: offers.deviceId, courier_id: courierId, customer_id: customerId }])

    // Checking in again joins the courier's row and leaves its ID alone.
    await alerts.refresh(rider)
    expect(live()).toMatchObject([{ uuid: offers.deviceId, courier_id: courierId, customer_id: customerId }])

    // Offers off: their own orders go on under the ID the phone signed them up with.
    expect((await post(`/courier/${courierId}/offer-notifications/unsubscribe`, offers, headers)).status).toBe(200)
    expect(live()).toMatchObject([{ uuid: (await alerts.read())!.id.toLowerCase(), courier_id: null, customer_id: customerId, token: state.token }])

    // Offers on again, then signed out: the phone takes its order alerts back by that ID.
    const again = { ...offers, deviceId: crypto.randomUUID() }
    expect((await post(`/courier/${courierId}/offer-notifications`, again, headers)).status).toBe(200)
    expect(live()).toMatchObject([{ uuid: again.deviceId, customer_id: customerId }])
    await alerts.refresh(as('guest:one', guest))
    expect(live()).toMatchObject([{ uuid: again.deviceId, courier_id: courierId, customer_id: null }])
  })

  test('the app keeps the sign-up true while it runs, and opens what a tapped alert is about', async () => {
    const { owner, businessId } = await connectedShop()
    const { host, alerts, state, listeners, as } = phone()
    let session = as('session:owner', owner)
    await alerts.enable(session, { kitchen: { id: businessId, slug: 'a-shop' } })
    const stop = runNativeOrderAlerts(host, { origin, bindSession: async () => session as any })
    const tap = (detail: Record<string, unknown>) => globalThis.dispatchEvent(new CustomEvent('craftNotificationResponse', { detail }))
    try {
      listeners.token.forEach(listener => listener('rotated-phone-token-0123456789'))
      await waitFor(() => devices()[0]!.token === 'rotated-phone-token-0123456789', 'the new token')

      tap({ category: 'kitchen_order', businessId: String(businessId), orderId: '7' })
      await waitFor(() => state.opened.length === 1, 'the board')
      tap({ category: 'order_milestone', trackingToken: 'a'.repeat(24) })
      await waitFor(() => state.opened.length === 2, 'the order')
      tap({ category: 'order_milestone', trackingToken: '../account' })
      tap({ category: 'kitchen_order', businessId: '999999' })
      expect(state.opened).toEqual(['/operator/a-shop', `/track?code=${'a'.repeat(24)}`])

      // Signed out: the snapshot every sign-out writes is all it takes.
      session = as('guest:one', guest)
      listeners.snapshot.forEach(listener => listener(SESSION_SNAPSHOT))
      await waitFor(() => devices()[0]!.active === 0, 'the sign-up is taken back')
      // The phone forgets it once the server has.
      while (await alerts.read())
        await Bun.sleep(5)
    }
    finally {
      stop()
    }
    expect(state.opened).toHaveLength(2)
    expect([listeners.token, listeners.state, listeners.snapshot].map(list => list.length)).toEqual([0, 0, 0])
  })
})

describe('the screens that ask', () => {
  let bundle = ''
  beforeAll(async () => {
    bundle = (await compileNativeBundle({
      screens: Object.fromEntries(['Track', 'Operator', 'Home'].map(name => [name, join(process.cwd(), `resources/native/${name}.stx`)])),
      initialScreen: 'Home',
      root: process.cwd(),
    })).code
  }, 90_000)

  const code = 'b'.repeat(24)
  function mount(name: string, answers: (path: string) => unknown, params: Record<string, unknown> = {}) {
    const { host, state } = phone()
    const sent: Array<{ path: string, body: any }> = []
    const screen = mountNativeScreen(bundle, name, {
      appURL: origin, apiBase: origin, platform: 'ios', params,
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { 'tipami.visitor': 'alertscreenfixture1', [`tipami.session:${origin}`]: 'fixture-token' },
      capabilities: ['push', 'crypto', 'storageSetIfAbsent', 'storageCompareAndSet'],
      native(module, method, args) {
        const answer = { Push: host.push, Crypto: host.crypto, Storage: host.storage }[module as 'Push'] as Record<string, any> | undefined
        return answer?.[method]?.(...args)
      },
      api(path, init) {
        if (path.startsWith('/api/push/')) {
          sent.push({ path, body: JSON.parse(String(init.body)) })
          return { data: { ok: true } }
        }
        return answers(path) ?? { data: [] }
      },
    })
    return { screen, state, sent }
  }
  const order = (mine: boolean) => ({ data: {
    status: 'PROCESSING', orderType: 'PICKUP', items: [], business: { name: 'Fixture Kitchen', slug: 'fixture-kitchen' }, handoff: { mine },
  } })

  test('following an order of their own signs a buyer up; somebody else\'s link does not ask', async () => {
    const own = mount('Track', path => path === `/api/orders/track/${code}` ? order(true) : undefined, { code })
    await waitFor(() => own.sent.length > 0, 'the sign-up')
    expect(own.sent[0]).toMatchObject({ path: '/api/push/register', body: { orders: true, token: own.state.token, platform: 'ios' } })
    expect(own.sent[0]!.body.businessIds).toBeUndefined()
    expect(own.state.asked).toBe(1)
    own.screen.unmount()

    const shared = mount('Track', path => path === `/api/orders/track/${code}` ? order(false) : undefined, { code })
    await shared.screen.waitFor(() => shared.screen.texts().includes('Fixture Kitchen'), 'the shared order')
    await shared.screen.settle()
    expect(shared.state.asked).toBe(0)
    expect(shared.sent).toEqual([])
    shared.screen.unmount()
  }, 30_000)

  test('Home asks for nothing, and an operator who opens their board is signed up for that kitchen', async () => {
    const home = mount('Home', () => undefined)
    await home.screen.waitFor(() => Boolean(home.screen.byTestID('native-home-search')), 'Home')
    await home.screen.settle()
    expect(home.state.asked).toBe(0)
    home.screen.unmount()

    const { screen, state, sent } = mount('Operator', (path) => {
      if (path === '/api/me')
        return { data: { user: { id: 2 }, businesses: [{ slug: 'a-shop', name: 'A Shop' }], permissions: [] } }
      if (path === '/api/manage/a-shop')
        return { data: { business: { id: 31, slug: 'a-shop', name: 'A Shop', type: 'restaurant', currency: 'usd' }, items: [], hours: [], counts: { tables: 0 } } }
      if (path === '/api/merchant/a-shop/board')
        return { data: { active: [], completed: [], today: { orders: 0, grossCents: 0, netCents: 0 }, business: { timeZone: 'UTC' } } }
    }, { slug: 'a-shop' })
    await waitFor(() => sent.length > 0, 'the sign-up')
    expect(sent[0]).toMatchObject({ path: '/api/push/register', body: { orders: false, businessIds: [31], token: state.token } })
    expect(state.asked).toBe(1)
    screen.unmount()
  }, 30_000)
})
