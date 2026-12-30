import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { status } from '@stacksjs/stx/native/testing'
import { translateFor } from '../../app/Actions/Locale/translate'
import { isNativeVisible, mountNativeScreen } from '../support/native-screen'

const origin = 'https://tipami.example.invalid'
const sessionTokenKey = `tipami.session:${origin}`
let code = ''

beforeAll(async () => {
  code = (await compileNativeBundle({
    screens: { Operator: join(process.cwd(), 'resources/native/Operator.stx') },
    initialScreen: 'Operator',
    root: process.cwd(),
  })).code
}, 30_000)

function order(id: number, extra: Record<string, unknown> = {}) {
  return {
    id, status: 'PENDING', orderType: 'PICKUP', minutesAgo: 3, note: 'No onions', awaitingPayment: false,
    items: [{ id: id * 10, name: 'Tagliatelle', quantity: 2, substitution: null }], canSubstitute: false, ...extra,
  }
}

const day = (dayOfWeek: number, isClosed: boolean) => ({
  dayOfWeek, isClosed, revision: 1,
  intervals: isClosed ? [] : [{ opensAt: 600, closesAt: 900 }],
  lastIntervals: isClosed ? [{ opensAt: 840, closesAt: 1200 }] : undefined,
})

const open: Array<{ unmount: () => void }> = []
afterEach(() => {
  for (const screen of open.splice(0))
    screen.unmount()
})

/** The merchant screen of a home kitchen, over an API the test can break. */
function merchant(language = 'en', second = false) {
  const server = { orders: [order(1)], down: false, me: 200, manage: 200, posts: [] as Array<{ path: string, body: any }>, boardReads: 0, zia: 0 }
  const timers = new Set<() => void>()
  const screen = mountNativeScreen(code, 'Operator', {
    appURL: origin,
    apiBase: origin,
    platform: 'ios',
    snapshots: { 'tipami-language': language },
    sessionTokenKey,
    params: { slug: 'ammas-table' },
    capabilities: ['crypto'],
    globals: {
      // The board's own refresh is the only wait this long; the test fires it.
      setTimeout(callback: () => void, delay: number) {
        if (delay < 11_000)
          return setTimeout(callback, delay)
        timers.add(callback)
        return callback as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout(handle: any) {
        if (!timers.delete(handle))
          clearTimeout(handle)
      },
    },
    native(module: string, method: string, args: unknown[]) {
      if (module === 'SecureStorage' && method === 'get')
        return String(args[0]) === sessionTokenKey ? 'fixture:operator-token' : 'existingguestfixture'
      if (module === 'Crypto' && method === 'randomUUID')
        return crypto.randomUUID()
    },
    async api(path: string, init: RequestInit) {
      if (server.down)
        throw new TypeError('Load failed')
      if ((init.method ?? 'GET') === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}'))
        server.posts.push({ path, body })
        if (path.endsWith('/hours'))
          return status(200, { data: { day: { ...day(body.dayOfWeek, body.isClosed), intervals: body.intervals } } })
        return status(200, { data: {} })
      }
      if (path === '/api/me')
        return status(server.me, { data: { user: { id: 2 }, businesses: [{ slug: 'ammas-table', name: 'Amma\'s Table' }, ...(second ? [{ slug: 'zia', name: 'Zia' }] : [])], permissions: [] } })
      if (path.startsWith('/api/merchant/zia'))
        server.zia++
      if (path === '/api/manage/ammas-table') {
        return status(server.manage, { data: {
          business: { slug: 'ammas-table', name: 'Amma\'s Table', type: 'home_kitchen', currency: 'usd', prepTimeMinutes: 45, deliveryRadiusMeters: 3000, offersPickup: true },
          items: [], hours: [day(1, false), day(2, true)], counts: { tables: 0 },
        } })
      }
      if (path.endsWith('/board')) {
        server.boardReads++
        return status(200, { data: { active: server.orders, today: { netCents: 0 } } })
      }
      if (path.endsWith('/kitchen-status'))
        return status(200, { data: { ordersPaused: false, busyPrepBumpMinutes: 0, effectivePrepMinutes: 20 } })
      return status(404, {})
    },
  } as any)
  open.push(screen)
  const tick = () => {
    const due = [...timers]
    timers.clear()
    for (const callback of due) callback()
  }
  return { server, screen, tick, timers }
}

describe('the merchant screen in the app', () => {
  test('a new order appears without touching the screen', async () => {
    const { server, screen, tick, timers } = merchant()
    await screen.waitFor(() => Boolean(screen.byTestID('native-operator-order-1')), 'the first order')
    server.orders = [order(1), order(2)]
    await screen.waitFor(() => timers.size > 0, 'the next read is planned')
    tick()
    await screen.waitFor(() => Boolean(screen.byTestID('native-operator-order-2')), 'the new order')
  })

  test('a lost connection keeps the tickets and says they are old, then clears', async () => {
    const { server, screen, tick, timers } = merchant()
    await screen.waitFor(() => Boolean(screen.byTestID('native-operator-order-1')) && timers.size > 0, 'the first order')
    server.down = true
    tick()
    await screen.waitFor(() => isNativeVisible(screen, 'native-operator-stale'), 'the stale warning')
    expect(screen.byTestID('native-operator-order-1')).toBeTruthy()
    server.down = false
    await screen.waitFor(() => timers.size > 0, 'another read is planned')
    tick()
    await screen.waitFor(() => !isNativeVisible(screen, 'native-operator-stale'), 'the warning to clear')
  })

  test('a write that never arrives is said, not swallowed', async () => {
    const { server, screen } = merchant()
    await screen.waitFor(() => Boolean(screen.byTestID('native-operator-advance-1')), 'the order button')
    server.down = true
    screen.press(screen.byTestID('native-operator-advance-1')!)
    await screen.waitFor(() => screen.texts().includes(translateFor('kitchen.update_failed', 'en')), 'the failure')
    expect(screen.byTestID('native-operator-advance-1')?.props.disabled).toBe(false)
  })

  test('a first load that fails offers another try, and does not claim access is missing', async () => {
    const { server, screen } = merchant()
    server.me = 500
    await screen.waitFor(() => isNativeVisible(screen, 'native-operator-failed'), 'the failure')
    expect(isNativeVisible(screen, 'native-operator-denied')).toBe(false)
    server.me = 200
    screen.press(screen.byTestID('native-operator-retry')!)
    await screen.waitFor(() => Boolean(screen.byTestID('native-operator-order-1')), 'the board')
  })

  test('a switch that fails does not put the other restaurant\'s tickets under this one', async () => {
    const { server, screen, tick, timers } = merchant('en', true)
    await screen.waitFor(() => Boolean(screen.byTestID('native-operator-order-1')) && timers.size > 0, 'the first order')
    screen.press(screen.byTestID('native-operator-business-zia')!)
    // Wait for the failed switch's Promise.all to settle before snapshotting request counts.
    await screen.waitFor(() => screen.texts().includes(translateFor('manage.load_failed', 'en')), 'the switch failure')
    await screen.waitFor(() => timers.size > 0, 'another read is planned')
    const asked = server.zia
    const own = server.boardReads
    expect(asked).toBeGreaterThan(0)
    tick()
    await screen.waitFor(() => timers.size > 0, 'the read after that is planned')
    expect(server.zia).toBe(asked)
    expect(server.boardReads).toBe(own)
    expect(screen.byTestID('native-operator-order-1')).toBeTruthy()
  })

  test('opening a closed cooking day sends the hours it had before', async () => {
    const { server, screen } = merchant()
    await screen.waitFor(() => Boolean(screen.byTestID('native-operator-order-1')), 'the board')
    screen.press(screen.byTestID('native-operator-tab-studio')!)
    await screen.waitFor(() => Boolean(screen.byTestID('native-hk-day-2')), 'the days')
    screen.press(screen.byTestID('native-hk-day-2')!)
    await screen.waitFor(() => server.posts.length === 1, 'the change')
    expect(server.posts[0]!.body).toMatchObject({ dayOfWeek: 2, isClosed: false, intervals: [{ opensAt: 840, closesAt: 1200 }] })
  })

  test('tickets are labelled in the device language', async () => {
    const { screen } = merchant('de')
    await screen.waitFor(() => Boolean(screen.byTestID('native-operator-order-1')), 'the order')
    expect(screen.texts()).toContain(translateFor('studio.order_ref', 'de', { id: 1 }))
    expect(screen.texts().join('|')).not.toMatch(/Order #|min ago|Note:|PENDING/)
  })
})
