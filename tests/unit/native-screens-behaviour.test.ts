import type { ActivityOrder } from '../../app/Shared/order-activity-state'
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { status } from '@stacksjs/stx/native/testing'
import { isNativeVisible, mountNativeScreen } from '../support/native-screen'

/*
 * What the native screens do when life gets in the way: the app goes to the
 * background, somebody else signs in, a tab is tapped, an order ends.
 */

const origin = 'https://tipami.example.invalid'
const sessionTokenKey = `tipami.session:${origin}`
const code = '111111111111111111111111'
let bundle = ''

beforeAll(async () => {
  const names = ['Track', 'Place', 'Courier', 'Account', 'Home', 'Orders']
  bundle = (await compileNativeBundle({
    screens: Object.fromEntries(names.map(name => [name, join(process.cwd(), `resources/native/${name}.stx`)])),
    initialScreen: 'Home',
    root: process.cwd(),
  })).code
}, 90_000)

type Options = NonNullable<Parameters<typeof mountNativeScreen>[2]>
const mounted: Array<{ unmount: () => void }> = []
afterEach(() => {
  for (const screen of mounted.splice(0))
    screen.unmount()
})

function mount(name: string, options: Options) {
  const screen = mountNativeScreen(bundle, name, {
    appURL: origin,
    apiBase: origin,
    platform: 'ios',
    sessionTokenKey,
    secureStorage: { 'tipami.visitor': 'nativebehaviourfixture', [sessionTokenKey]: 'fixture-token' },
    native(module: string, method: string, args: unknown[]) {
      if (module === 'SecureStorage' && method === 'get')
        return screen.secureStorage[String(args[0])] ?? null
      if (module === 'Crypto' && method === 'randomUUID')
        return crypto.randomUUID()
    },
    ...options,
  })
  mounted.push(screen)
  return screen
}

/** A lock screen that writes down what it was asked to show. */
function lockScreen(running: Array<{ id: string, activityId: string, title: string }> = []) {
  const shown: Array<{ name: 'start' | 'update' | 'end', status?: string }> = []
  return {
    shown,
    liveActivity: {
      isAvailable: async () => true,
      list: async () => running.map(entry => ({ ...entry })),
      async start(options: { activityId: string, title: string, status?: string }) {
        running.push({ id: `phone-${options.activityId}`, activityId: options.activityId, title: options.title })
        shown.push({ name: 'start', status: options.status })
        return { id: `phone-${options.activityId}` }
      },
      async update(_id: string, state: { status?: string }) { shown.push({ name: 'update', status: state.status }) },
      async end(id: string, state?: { status?: string }) {
        running.splice(0, running.length, ...running.filter(entry => entry.id !== id))
        shown.push({ name: 'end', status: state?.status })
      },
      pushToken: async () => 'apple-token',
    },
  }
}

describe('tracking an order', () => {
  function tracking(extra: Options = {}) {
    const server = {
      order: {
        status: 'OUT_FOR_DELIVERY', orderType: 'DELIVERY', timeZone: 'Europe/Berlin', currency: 'eur',
        business: { name: 'Fixture Kitchen', slug: 'fixture-kitchen' },
        delivery: { editable: true, instructions: 'Old note', phone: '555', dropoffOption: 'door' },
        handoff: { mine: true, messaging: true, unread: 0, courier: { name: 'Ada', phone: '+49 30 1' } },
        items: [{ name: 'Pizza', quantity: 1 }], dropoffPinCode: '0428', rateable: true,
      } as Record<string, any>,
      messages: [] as Array<{ id: number, mine: boolean, body: string, at: string }>,
      tokens: [] as unknown[],
    }
    const screen = mount('Track', {
      params: { code },
      capabilities: ['eventStream', 'crypto'],
      api(path, init) {
        if (path.endsWith('/activity')) {
          server.tokens.push(JSON.parse(String(init.body)))
          return { data: {} }
        }
        if (path.endsWith('/messages')) {
          server.order.handoff.unread = 0
          return { data: { open: true, messages: server.messages } }
        }
        if (path === `/api/orders/track/${code}`)
          return { data: server.order }
        return { data: [] }
      },
      ...extra,
    })
    return { server, screen }
  }

  test('a half-written delivery note survives a visit to another app, and the door PIN does not', async () => {
    const { screen } = tracking({ params: { code, edit: 'delivery' } })
    const note = () => screen.find(node => node.type === 'TextInput' && node.props.value === 'Second door on the left')
    await screen.waitFor(() => screen.texts().includes('0428'), 'the order')
    await screen.waitFor(() => Boolean(screen.find(node => node.props?.value === 'Old note')), 'the delivery form opens')
    screen.type(screen.find(node => node.props?.value === 'Old note')!, 'Second door on the left')
    await screen.waitFor(() => Boolean(note()), 'the new note')

    screen.background()
    await screen.settle()
    expect(screen.texts()).not.toContain('0428')
    screen.resume()
    await screen.waitFor(() => screen.texts().includes('0428'), 'the order is read again')
    expect(note()).toBeTruthy()
  })

  test('a line from the courier appears in the open chat', async () => {
    const { server, screen } = tracking({ params: { code, message: '1' } })
    await screen.waitFor(() => screen.streams.some(stream => stream.open), 'live updates')
    await screen.settle()
    server.messages = [{ id: 1, mine: false, body: 'I am at the gate', at: '2026-12-01T12:00:00Z' }]
    server.order.handoff.unread = 1
    screen.streams.at(-1)!.write('data: {"channel":"private-order.1.tracking","event":"order:changed"}\n\n')
    await screen.waitFor(() => screen.texts().includes('I am at the gate'), 'the new line without reopening the chat')
  })

  test('the order is on the lock screen, leaves its token with the server, and says when it arrived', async () => {
    const phone = lockScreen()
    const { server, screen } = tracking({ craft: { liveActivity: phone.liveActivity } })
    await screen.waitFor(() => phone.shown.length > 0 && server.tokens.length > 0, 'a Live Activity')
    expect(phone.shown[0]).toEqual({ name: 'start', status: 'Heading your way' })
    expect(server.tokens).toEqual([{ pushToken: 'apple-token', locale: 'en' }])

    server.order = { ...server.order, status: 'DELIVERED', handoff: { ...server.order.handoff, deliveredAt: new Date().toISOString() } } satisfies Partial<ActivityOrder> & Record<string, unknown>
    screen.streams.at(-1)!.write('data: {"channel":"private-order.1.tracking","event":"order:changed"}\n\n')
    await screen.waitFor(() => phone.shown.some(entry => entry.name === 'end'), 'its last word')
    expect(phone.shown.at(-1)!.status).toStartWith('Order delivered at')
  })

  test('a tap on a delivered order\'s lock screen card opens its rating', async () => {
    const { screen } = tracking({
      params: { code, from: 'activity' },
      api: path => path === `/api/orders/track/${code}`
        ? { data: { status: 'DELIVERED', orderType: 'DELIVERY', rateable: true, business: { name: 'Fixture Kitchen', slug: 'fixture-kitchen' }, items: [] } }
        : { data: [] },
    })
    await screen.waitFor(() => screen.opened.length > 0, 'the rating page')
    expect(screen.opened).toEqual([`/rate?code=${code}`])
  })
})

describe('a place', () => {
  const review = (id: number) => ({ id, title: `Review ${id}`, body: 'Good', rating: 4, author: 'Ann', createdAt: '2026-11-01 10:00:00', helpfulCount: 0 })
  const dish = { id: 5, name: 'Tagliatelle', priceCents: 1200, groups: [], allergens: [], dietaryTags: [] }

  function place(sections: unknown[] = [{ id: 1, name: 'Pasta', items: [dish] }]) {
    const hold: { menu?: Promise<void> } = {}
    const screen = mount('Place', {
      params: { slug: 'nonna-pia' },
      async api(path) {
        if (path.includes('/questions'))
          return { data: { questions: [], total: 0, nextOffset: null } }
        if (path.includes('/reviews?page=2'))
          return { data: { reviews: [review(20)], pagination: { current_page: 2, per_page: 10, has_more_pages: false } } }
        if (path.includes('/reviews?'))
          return { data: { reviews: [review(21)], pagination: { current_page: 1, per_page: 10, has_more_pages: true }, stats: { average: 4, count: 2, distribution: [0, 0, 0, 2, 0] } } }
        if (path.endsWith('/menu')) {
          await hold.menu
          return { data: { business: { slug: 'nonna-pia', currency: 'usd', offersPickup: true }, sections } }
        }
        if (path === '/api/profile')
          return { data: { name: 'Maya Okafor', dietaryTags: [], allergenExclusions: [] } }
        if (path === '/api/businesses/nonna-pia')
          return { data: { business: { name: 'Nonna Pia', slug: 'nonna-pia', is_partner: true } } }
        return { data: [] }
      },
    })
    return { screen, hold }
  }

  test('its tabs switch between the menu, what it is like, and help', async () => {
    const { screen } = place()
    await screen.waitFor(() => screen.texts().includes('Tagliatelle'), 'menu is shown')
    const sections = ['native-place-tab-menu', 'native-place-tab-about', 'native-place-community']
    const visible = () => sections.filter(id => isNativeVisible(screen, id))
    expect(visible()).toEqual(['native-place-tab-menu'])
    screen.press(screen.byTestID('native-place-tab-about-button')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-place-tab-about') && screen.texts().includes('Review 21'), 'About')
    expect(visible()).toEqual(['native-place-tab-about'])
    screen.press(screen.byTestID('native-place-tab-support-button')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-place-community'), 'Support')
    expect(visible()).toEqual(['native-place-community'])
    screen.press(screen.byTestID('native-place-tab-menu-button')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-place-tab-menu'), 'Menu')
  })

  test('without a menu there is nothing to tab between, so everything shows', async () => {
    const { screen } = place([])
    await screen.waitFor(() => screen.texts().includes('Review 21'), 'the reviews')
    expect(isNativeVisible(screen, 'native-place-tabs')).toBe(false)
    expect(isNativeVisible(screen, 'native-place-tab-about')).toBe(true)
    expect(isNativeVisible(screen, 'native-place-community')).toBe(true)
  })

  test('the community button opens the tab it scrolls to', async () => {
    const { screen } = place()
    await screen.waitFor(() => screen.texts().includes('Tagliatelle'), 'the menu')
    screen.press(screen.byTestID('native-place-community-link')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-place-community'), 'the questions')
  })

  test('coming back keeps the reviews already read', async () => {
    const { screen } = place()
    await screen.waitFor(() => Boolean(screen.byTestID('native-place-tab-about-button')), 'the tabs load')
    screen.press(screen.byTestID('native-place-tab-about-button')!)
    await screen.waitFor(() => screen.texts().includes('Review 21'), 'the reviews')
    screen.press(screen.byTestID('native-place-reviews-more')!)
    await screen.waitFor(() => screen.texts().includes('Review 20'), 'the next page')
    screen.disappear()
    screen.appear()
    await screen.settle()
    expect(screen.texts()).toContain('Review 20')
  })

  test('the heading is one element from the first answer to the last', async () => {
    let release = () => {}
    const { screen, hold } = place()
    hold.menu = new Promise<void>((done) => { release = done })
    const heading = () => screen.find(node => node.type === 'Text' && JSON.stringify(node).includes('Nonna Pia') && String(node.style.fontSize) === '26')
    await screen.waitFor(() => Boolean(heading()), 'the name before the menu')
    const first = heading()!.id
    release()
    await screen.waitFor(() => screen.texts().includes('Tagliatelle'), 'the menu')
    expect(heading()!.id).toBe(first)
  })

  test('the next person on the phone does not see what the last one typed', async () => {
    const { screen } = place()
    const title = () => screen.byTestID('native-place-review-title')
    await screen.waitFor(() => Boolean(screen.byTestID('native-place-tab-about-button')), 'the tabs load')
    screen.press(screen.byTestID('native-place-tab-about-button')!)
    await screen.waitFor(() => Boolean(title()) && screen.texts().includes('Review 21'), 'the review form')
    screen.type(title()!, 'My private draft')
    await screen.waitFor(() => title()?.props.value === 'My private draft', 'the draft')
    screen.keepSnapshot('tipami-session', 'signed-out')
    await screen.waitFor(() => !title()?.props.value, 'the draft is gone after signing out')
  })
})

test('a courier sees the pay, the way and the time left before answering an offer', async () => {
  const screen = mount('Courier', {
    api(path) {
      if (path === '/api/me')
        return { data: { user: { id: 3 }, courier: { id: 7 } } }
      if (path.endsWith('/console')) {
        return { data: {
          courier: { id: 7, name: 'Ada', status: 'available', vehicleType: 'bicycle' }, current: null, stops: [], runs: [],
          earnings: { deliveries: 0, currency: 'usd' },
          offer: {
            id: 1, orderId: 2, businessName: 'Nonna Pia', pickupAddress: '1 Main St', dropoffArea: 'Venice', expiresAt: Math.floor(Date.now() / 1000) + 45,
            guaranteedPayCents: 1250, basePayCents: 700, tipCents: 400, peakIncentiveCents: 150, currency: 'usd', totalDistanceMeters: 3219, estimatedMinutes: 18,
          },
        } }
      }
      return status(404, {})
    },
  })
  await screen.waitFor(() => screen.texts().includes('Nonna Pia'), 'the offer')
  const texts = screen.texts()
  expect(texts).toContain('$12.50')
  expect(texts).toContain('Fee $7.00 · Tip $4.00 · +$1.50 peak')
  expect(texts).toContain('Dropoff: Venice · 2 mi · ~18 min')
  const left = () => screen.texts().find(text => /^0:[0-4]\d$/.test(text))
  const first = left()
  expect(first).toBeTruthy()
  await screen.waitFor(() => left() !== first, 'the time counts down', 3000)
})

describe('your data on the account screen', () => {
  function account(answer: { status: number, body: unknown }) {
    const sent: Array<{ method?: string, path: string, body: unknown }> = []
    const shared: any[] = []
    const screen = mount('Account', {
      craft: { share: { share: async (options: unknown) => { shared.push(options); return true } } },
      api(path, init) {
        if (path === '/api/account' && init.method === 'DELETE') {
          sent.push({ method: init.method, path, body: JSON.parse(String(init.body)) })
          return status(answer.status, answer.body)
        }
        if (path === '/api/account/export')
          return { user: { email: 'maya@example.invalid' } }
        if (path === '/api/me')
          return { data: { user: { id: 1, name: 'Maya Okafor', email: 'maya@example.invalid' }, businesses: [], permissions: [] } }
        return { data: {} }
      },
    })
    return { screen, sent, shared }
  }

  async function confirmDeletion(screen: ReturnType<typeof account>['screen']) {
    await screen.waitFor(() => Boolean(screen.byTestID('native-account-delete')), 'the choice')
    screen.press(screen.byTestID('native-account-delete')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-account-delete-confirm'), 'the warning')
    screen.type(screen.byTestID('native-account-delete-password')!, 'fixture-password')
    await screen.settle()
    screen.press(screen.byTestID('native-account-delete-submit')!)
  }

  test('a copy goes to the share sheet', async () => {
    const { screen, shared } = account({ status: 200, body: {} })
    await screen.waitFor(() => Boolean(screen.byTestID('native-account-export')), 'the choice')
    screen.press(screen.byTestID('native-account-export')!)
    await screen.waitFor(() => shared.length === 1, 'the share sheet')
    expect(JSON.parse(shared[0].text)).toEqual({ user: { email: 'maya@example.invalid' } })
  })

  test('deleting asks for the password and signs this phone out', async () => {
    const { screen, sent } = account({ status: 200, body: { data: {} } })
    await confirmDeletion(screen)
    await screen.waitFor(() => !screen.secureStorage[sessionTokenKey], 'the session is gone')
    expect(sent).toEqual([{ method: 'DELETE', path: '/api/account', body: { password: 'fixture-password' } }])
  })

  test('a refusal says why and keeps the session', async () => {
    const { screen } = account({ status: 422, body: { code: 'wrong_password', message: 'That password is not right.' } })
    await confirmDeletion(screen)
    await screen.waitFor(() => screen.texts().includes('That password is not right.'), 'the reason')
    expect(screen.secureStorage[sessionTokenKey]).toBe('fixture-token')
  })
})

test('the home screen reads the live order again when the app is reopened', async () => {
  let live = 'PENDING'
  const screen = mount('Home', {
    api(path) {
      if (path === '/api/orders/mine')
        return { data: [{ id: 1, status: live, trackingToken: code, businessName: 'Fixture Kitchen', orderType: 'PICKUP' }] }
      if (path.startsWith('/api/orders/track/'))
        return { data: { status: live, orderType: 'PICKUP', business: { name: 'Fixture Kitchen', slug: 'fixture-kitchen' }, items: [] } }
      return { data: [] }
    },
  })
  await screen.waitFor(() => screen.texts().includes('Order received'), 'the live order')
  live = 'PROCESSING'
  screen.background()
  screen.resume()
  await screen.waitFor(() => screen.texts().includes('Being prepared'), 'its new status without a pull')
})

describe('the home search row', () => {
  // The host hands a press to every Pressable around the one that was tapped.
  for (const [id, route] of [['native-home-search', '/search?region='], ['native-home-carts-btn', '/carts']]) {
    test(`${id} opens its own screen and no other`, async () => {
      const screen = mount('Home', { api: () => ({ data: [] }) })
      await screen.waitFor(() => Boolean(screen.byTestID(id!)), 'the search row')
      screen.press(screen.byTestID(id!)!)
      await screen.waitFor(() => screen.opened.length > 0, 'a screen opens')
      await screen.settle()
      expect(screen.opened).toHaveLength(1)
      expect(screen.opened[0]).toStartWith(route!)
    })
  }
})

describe('what a shopper does with a place besides ordering', () => {
  type Answer = (path: string, init?: { method?: string, body?: any }) => unknown
  function place(answer: Answer) {
    return mount('Place', {
      params: { slug: 'nonna-pia', party: 4 },
      api(path, init) {
        const own = answer(path, init as any)
        if (own !== undefined)
          return own
        if (path.endsWith('/menu'))
          return { data: { business: { slug: 'nonna-pia', currency: 'usd', offersPickup: true }, sections: [] } }
        if (path === '/api/profile')
          return { data: { name: 'Maya Okafor', dietaryTags: [], allergenExclusions: [] } }
        if (path === '/api/businesses/nonna-pia')
          return { data: { business: { name: 'Nonna Pia', slug: 'nonna-pia', is_partner: true }, acceptsWaitlist: true } }
        return { data: [] }
      },
    })
  }
  const ready = (screen: ReturnType<typeof mount>) => screen.waitFor(() => {
    const button = screen.byTestID('native-place-checkin')
    return Boolean(button) && !button!.props.disabled
  }, 'the place is ready')

  test('the waitlist takes the party and the name it was given, never an unnamed two', async () => {
    const joined: Array<Record<string, unknown>> = []
    const screen = place((path, init) => {
      if (!path.endsWith('/waitlist'))
        return undefined
      if (init?.method !== 'POST')
        return { data: { acceptsWaitlist: true, partyCount: 1 } }
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
      joined.push(body)
      if (joined.length === 1)
        return status(409, { message: 'You are already waiting at 2 places.' })
      return { data: { uuid: 'spot-1', position: 2, quotedWaitMinutes: 12, guestName: body.guestName } }
    })
    await ready(screen)
    await screen.waitFor(() => isNativeVisible(screen, 'native-waitlist-toggle'), 'the waitlist')
    expect(isNativeVisible(screen, 'native-waitlist-form')).toBe(false)
    screen.press(screen.byTestID('native-waitlist-toggle')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-waitlist-form'), 'its form')
    expect(joined).toEqual([])

    // Filled in from the table asked for and the signed-in person.
    expect(screen.byTestID('native-waitlist-name')!.props.value).toBe('Maya Okafor')
    expect(screen.texts()).toContain('Party size: 4')
    screen.type(screen.byTestID('native-waitlist-name')!, 'M')
    screen.press(screen.byTestID('native-waitlist-submit')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-waitlist-error'), 'a name too short is refused here')
    expect(joined).toEqual([])

    screen.type(screen.byTestID('native-waitlist-name')!, ' Maya ')
    screen.press(screen.byTestID('native-waitlist-more')!)
    await screen.waitFor(() => screen.texts().includes('Party size: 5'), 'one more guest')
    screen.press(screen.byTestID('native-waitlist-submit')!)
    await screen.waitFor(() => screen.texts().includes('You are already waiting at 2 places.'), 'why it was refused')
    screen.press(screen.byTestID('native-waitlist-submit')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-waitlist-position'), 'the held spot')
    expect(joined).toEqual([{ guestName: 'Maya', partySize: 5 }, { guestName: 'Maya', partySize: 5 }])
    expect(isNativeVisible(screen, 'native-waitlist-form')).toBe(false)
  })

  test('a check-in that failed says so', async () => {
    let up = false
    const screen = place(path => path.endsWith('/checkins') ? up ? { data: { id: 7 } } : status(503, {}) : undefined)
    await ready(screen)
    screen.press(screen.byTestID('native-place-checkin')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-place-checkin-error'), 'the failure is told')
    expect(screen.byTestID('native-place-checkin')!.props.accessibilityState).toEqual({ selected: false })
    up = true
    screen.press(screen.byTestID('native-place-checkin')!)
    await screen.waitFor(() => screen.texts().includes('Checked in'), 'checked in')
    expect(isNativeVisible(screen, 'native-place-checkin-error')).toBe(false)
  })

  test('lists that did not load offer another try, and a place that was not added says so', async () => {
    let lists = false
    let adding = false
    const screen = place((path) => {
      if (path === '/api/lists/mine')
        return lists ? { data: [{ slug: 'date-night', title: 'Date night' }] } : status(503, {})
      if (path === '/api/lists/date-night/items')
        return adding ? { data: { id: 1 } } : status(500, {})
    })
    await ready(screen)
    screen.press(screen.byTestID('native-place-add-list')!)
    await screen.waitFor(() => isNativeVisible(screen, 'native-list-picker-failed'), 'the lists did not load')
    expect(isNativeVisible(screen, 'native-list-picker-empty')).toBe(false)
    lists = true
    screen.press(screen.byTestID('native-list-picker-retry')!)
    await screen.waitFor(() => screen.texts().includes('Date night'), 'the lists')
    expect(isNativeVisible(screen, 'native-list-picker-failed')).toBe(false)
    const row = () => screen.byTestID('native-list-picker-date-night')!
    screen.press(row())
    await screen.waitFor(() => isNativeVisible(screen, 'native-list-picker-error'), 'it was not added')
    adding = true
    screen.press(row())
    await screen.waitFor(() => screen.texts().includes('Added to list'), 'it was added')
  })
})

test('table bookings that did not load say so and can be asked for again', async () => {
  let up = false
  const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
  const screen = mount('Orders', {
    api(path) {
      if (path !== '/api/reservations/mine')
        return { data: [] }
      return up
        ? { data: [{ id: 3, businessName: 'Nonna Pia', partySize: 2, reservedDate: day, timeSlot: '19:00', timeLabel: '7:00 PM', confirmationCode: 'TBL-3', status: 'confirmed' }] }
        : status(503, {})
    },
  })
  await screen.waitFor(() => isNativeVisible(screen, 'native-orders-bookings-failed'), 'the bookings did not load')
  up = true
  screen.press(screen.byTestID('native-orders-bookings-retry')!)
  await screen.waitFor(() => screen.texts().includes('TBL-3'), 'the booking')
  // The day as people say it, not the stored date.
  expect(screen.texts().join(' ')).not.toContain(day)
  expect(isNativeVisible(screen, 'native-orders-bookings-failed')).toBe(false)
})
