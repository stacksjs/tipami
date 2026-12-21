import type { NativeCraft } from '@stacksjs/stx/native'
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { androidIconTable } from '@stacksjs/actions/build/android-icons'
import { toCraftIosConfig } from '@stacksjs/actions/build/ios-config'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '../support/native-screen'
import { status } from '@stacksjs/stx/native/testing'
import mobile from '../../config/mobile'
import site from '../../config/site'
import { SESSION_SNAPSHOT } from '../../resources/functions/native-api'
import { nativeCheckout } from '../../resources/lib/native-checkout'
import { rememberNativePaymentReturn, restoreNativeBrowserCheckout } from '../../resources/lib/native-payment-return'
import launchTipami from '../../resources/mobile-app'
import { browserFallbackPage, mobileAppIcon, mobileFallbackPage, renderMobileAppIcon, renderMobileFallback, touchIcon } from '../../scripts/build-mobile-assets'

test('both Craft shells render native STX screens with shared tabs and offline assets', () => {
  for (const shell of [mobile.ios, mobile.android]) {
    expect(shell.renderer).toBe('native')
    expect(shell.appName).toBe(site.name)
    expect(shell.capabilities.deepLinks).toBe(true)
    expect(shell.urlSchemes).toContain('tipami')
    expect(shell.nativeScreensDir).toBe('resources/native')
    expect(shell.nativeApp).toBe('resources/mobile-app.ts')
    expect(shell.tabs?.map(tab => tab.id)).toEqual(['/', '/discover', '/saved', '/orders', '/account'])
    expect(shell.nativeScreens).toMatchObject({
      '/': 'Home',
      '/discover': 'Discover',
      '/places/:slug': 'Place',
      '/checkout/:slug': 'Checkout',
      '/t/:token': 'Table',
      '/saved': 'Saved',
      '/orders': 'Orders',
      '/track': 'Track',
      '/account': 'Account',
      '/courier': 'Courier',
    })
  }

  expect(mobile.android.appIcon).toBe(mobile.ios.appIcon)
  expect(mobile.ios.bundleId).toBe('org.tipami.app')
  expect(mobile.android.packageName).toBe(mobile.ios.bundleId)
  expect(mobile.android.version).toBe(mobile.ios.version)
  expect(String(mobile.android.versionCode)).toBe(mobile.ios.buildNumber)
})

test('the app entrypoint leaves registered deep links with the native shell', async () => {
  const calls: string[] = []
  const host = {
    capabilities: {},
    app: { url: 'https://tipami.invalid/' },
    navigation: { open(path: string) { calls.push(path); return path } },
    deepLinks: {
      async getInitialURL() {
        calls.push('read launch link')
        return 'tipami://places/a-shop'
      },
      onLink() {
        calls.push('listen for links')
        return () => {}
      },
    },
  } as unknown as NativeCraft
  const stop = launchTipami(host)
  await Promise.resolve()
  stop()
  expect(calls).toEqual([])
})

test('the native claim review says whether the claimant confirmed their address', async () => {
  const compiled = await compileNativeBundle({
    screens: { Admin: join(process.cwd(), 'resources/native/Admin.stx') },
    initialScreen: 'Admin',
    root: process.cwd(),
  })
  const claim = { businessSlug: 'a-shop', businessName: 'A Shop', claimantName: 'Ada', claimantEmail: 'ada@a-shop.test', role: 'owner', status: 'pending', domainMatch: false }
  const screen = mountNativeScreen(compiled.code, 'Admin', {
    appURL: 'https://tipami.invalid',
    apiBase: 'https://tipami.invalid',
    sessionTokenKey: 'tipami.session:https://tipami.invalid',
    secureStorage: { 'tipami.session:https://tipami.invalid': 'operator-fixture-token', 'tipami.visitor': 'existingguestfixture' },
    api(path) {
      const { pathname } = new URL(path, 'https://tipami.invalid')
      if (pathname === '/api/me')
        return { data: { admin: true, permissions: ['claims.read', 'claims.decide'] } }
      if (pathname === '/api/claims')
        return {
          data: [
            { ...claim, id: 1, emailVerified: false, domainVerified: false, message: 'I run the kitchen.' },
            { ...claim, id: 2, emailVerified: true, domainVerified: false },
            { ...claim, id: 3, emailVerified: true, domainVerified: true },
          ],
        }
      return { data: {} }
    },
  })
  try {
    await screen.waitFor(() => Boolean(screen.byTestID('native-admin-claim-address-1')), 'the claims load')
    screen.press(screen.byTestID('native-admin-tab-claims')!)
    await screen.waitFor(() => screen.texts().includes('Email not confirmed'), 'the unconfirmed claim says so')
    expect(screen.texts()).toContain('Email confirmed')
    expect(screen.texts()).toContain('Domain verified')
    expect(screen.texts()).toContain('I run the kitchen.')
  }
  finally {
    screen.unmount()
  }
}, 30_000)

test('a launch drops the signed-in user an older build kept in the plain session snapshot', async () => {
  const snapshots = new Map<string, unknown>([[SESSION_SNAPSHOT, { signedIn: true, user: { name: 'Ada', email: 'ada@example.test' }, at: 7 }]])
  const host = {
    app: { url: 'https://tipami.invalid/' },
    capabilities: {},
    snapshots: {
      get: (name: string) => snapshots.get(name),
      set: (name: string, value: unknown) => { snapshots.set(name, value) },
      onChange: () => () => {},
    },
  } as unknown as NativeCraft
  const stop = launchTipami(host)
  for (let tick = 0; tick < 20 && (snapshots.get(SESSION_SNAPSHOT) as { user?: unknown }).user; tick++)
    await new Promise(resolve => setTimeout(resolve, 5))
  stop()
  expect(snapshots.get(SESSION_SNAPSHOT)).toEqual({ signedIn: true, at: 7 })
})

test('Android restores the current buyer’s verified browser payment after a cold start', async () => {
  const origin = 'https://tipami.example.invalid'
  const values = new Map<string, string>()
  const opened: string[] = []
  const reads: string[] = []
  const placementKey = '7a1c0149-d2bf-4b2a-a409-2bb088c81116'
  let state = 'payment_intent_created'
  const buyer = {
    scope: 'session:receipt-buyer',
    current: async () => true,
    async send(path: string, method?: string) {
      reads.push(`${method} ${path}`)
      return { ok: true, status: 200, body: { data: { state, receipt: { orderId: 7, trackingToken: 'restored-order' }, failure: null } } }
    },
  }
  const host = {
    platform: 'android',
    crypto: { randomUUID: async () => '60be8a2e-d2bf-4b2a-a409-2bb088c81116' },
    secureStorage: { get: key => values.get(key), set: (key, value) => values.set(key, value), delete: key => values.delete(key) },
    navigation: { open: (path: string) => { opened.push(path); return path } },
  } as NativeCraft
  const api = { origin, bindExistingSession: async () => buyer, bindSession: async () => buyer }
  await rememberNativePaymentReturn(origin, host, buyer, '/checkout/a-shop?receipt=7')

  async function launch() {
    const dispose = restoreNativeBrowserCheckout(host, api)
    await Bun.sleep(0)
    dispose()
  }

  // No placed checkout on this device for that order: nothing to restore.
  await launch()
  expect(reads).toEqual([])
  values.set(`tipami.checkout:${origin}:session:receipt-buyer:a-shop`, JSON.stringify({ basket: [], placement: null, attempt: { placementKey, orderId: 7, trackingToken: 'restored-order' } }))
  await launch()
  expect(opened).toEqual([])
  state = 'succeeded'
  await launch()
  expect(opened).toEqual(['/checkout/a-shop?receipt=7'])
  await nativeCheckout(api, host, 'a-shop').acknowledgeBrowserPayment(7)
  await launch()
  expect(opened).toEqual(['/checkout/a-shop?receipt=7'])
  expect(reads).toEqual([`GET /api/checkout/attempts/${placementKey}`, `GET /api/checkout/attempts/${placementKey}`])
})

test('Android restores only the current guest’s confirmed split receipt after losing the callback', async () => {
  const origin = 'https://tipami.example.invalid'
  const code = 'groupfixture0000000000ab'
  const path = `/places/a-shop?group=${code}` as const
  const values = new Map<string, string>()
  const opened: string[] = []
  const reads: string[] = []
  let current = true
  let confirmed = false
  let uuid = 'share-one'
  let received = false
  const buyer = {
    scope: 'visitor:guest',
    current: async () => current,
    async send(route: string, method = 'GET', body?: unknown) {
      reads.push(method + ' ' + route)
      if (method === 'POST') {
        expect(body).toEqual({ verify: true })
        return { ok: true, status: 200, body: { data: { paid: confirmed } } }
      }
      return { ok: true, status: 200, body: { data: {
        businessSlug: 'a-shop', status: 'locked', hasCard: true, share: { uuid, status: received ? 'paid' : 'pending' },
        receipt: received ? { reference: uuid } : null,
      } } }
    },
  }
  const host = {
    platform: 'android',
    crypto: { randomUUID: async () => '60be8a2e-d2bf-4b2a-a409-2bb088c81116' },
    secureStorage: { get: key => values.get(key), set: (key, value) => values.set(key, value), delete: key => values.delete(key) },
    navigation: { open: (route: string) => { opened.push(route); return route } },
  } as NativeCraft
  const api = { origin, bindExistingSession: async () => buyer, bindSession: async () => buyer }
  const checkout = nativeCheckout(api, host, 'a-shop')
  async function launch() {
    const dispose = restoreNativeBrowserCheckout(host, api)
    await Bun.sleep(0)
    dispose()
  }
  await checkout.saveGroup({ code, name: 'Ben' })
  await checkout.groupPaymentBrowserPath(`/payment/native#own.${'a'.repeat(43)}`, code, uuid)
  await launch()
  expect(opened).toEqual([])
  expect(reads).toEqual([`GET /api/groups/${code}/split/mine`, `POST /api/groups/${code}/split/share-one/card`])
  confirmed = true
  uuid = 'rotated'
  await launch()
  expect(reads).toHaveLength(3)
  uuid = 'share-one'
  await checkout.saveGroup({ code: code + 'c', name: 'Ben' })
  await launch()
  expect(reads).toHaveLength(3)
  await checkout.saveGroup({ code, name: 'Ben' })
  current = false
  await launch()
  expect(opened).toEqual([])
  current = true
  await launch()
  expect(opened).toEqual([path])
  received = true
  const previousReads = reads.length
  await launch()
  expect(reads.slice(previousReads)).toEqual([`GET /api/groups/${code}/split/mine`])
  expect(opened).toEqual([path, path])
  await checkout.acknowledgeGroupPayment(code, uuid)
  await launch()
  expect(opened).toEqual([path, path])
})

test('every Android tab has a distinct packaged vector', () => {
  expect(mobile.android.nativeIcons?.collection).toBe('hugeicons')
  const table = androidIconTable(process.cwd(), {}, mobile.android.nativeIcons)
  const vectors = mobile.android.tabs!.map(tab => table?.icons[tab.symbol!])
  for (const vector of vectors)
    expect(vector).toMatch(/<(?:path|circle|rect)\b/)
  expect(new Set(vectors).size).toBe(vectors.length)
})

test('Android checkout and account controls package distinct vectors for each state', () => {
  const icons = androidIconTable(process.cwd(), {}, mobile.android.nativeIcons)!.icons
  for (const pair of [
    ['circle', 'largecircle.fill.circle'],
    ['square', 'checkmark.square.fill'],
    ['chevron.down', 'chevron.up'],
    ['banknote', 'creditcard'],
    ['calendar', 'clock'],
    ['shippingbox', 'flame'],
    ['apple.logo', 'globe'],
    ['lock.shield.fill', 'hand.raised'],
    ['person.crop.circle', 'person.crop.circle.badge.questionmark'],
    ['bubble.left.and.bubble.right', 'questionmark.bubble'],
  ]) {
    const vectors = pair.map(symbol => icons[symbol])
    for (const vector of vectors)
      expect(vector).toMatch(/<(?:path|circle|rect)\b/)
    expect(new Set(vectors).size).toBe(pair.length)
  }
})

test('all Tipami native STX screens compile into valid Craft bundles', async () => {
  const screensDir = join(process.cwd(), mobile.ios.nativeScreensDir!)
  const screens: Record<string, string> = {}
  for (const screen of Object.values(mobile.ios.nativeScreens!)) {
    const filePath = join(screensDir, `${screen}.stx`)
    expect(existsSync(filePath)).toBe(true)
    screens[screen] = filePath
  }

  const compiled = await compileNativeBundle({
    screens,
    initialScreen: 'Home',
    app: join(process.cwd(), mobile.ios.nativeApp!),
    root: process.cwd(),
    minify: true,
  })
  expect(compiled.code.length).toBeGreaterThan(500)
  expect(compiled.diagnostics.filter(d => !d.message.startsWith('dropped-subtree:'))).toEqual([])
}, 75_000)

test('native Search only shows suggestions for the current query in the selected market', async () => {
  const compiled = await compileNativeBundle({
    screens: { Search: join(process.cwd(), 'resources/native/Search.stx') },
    initialScreen: 'Search',
    root: process.cwd(),
  })
  const searches: string[] = []
  let complete: ((data: object) => void) | undefined
  const screen = mountNativeScreen(compiled.code, 'Search', {
    params: { region: 'wuppertal' },
    api(path) {
      const url = new URL(path, 'https://tipami.test')
      if (url.pathname !== '/api/search/typeahead')
        return { data: { orderAgain: [], dishesYoullLove: [], topCategories: [] } }
      searches.push(url.search)
      if (url.searchParams.get('q') === 'suppe')
        return new Promise<object>(resolve => { complete = resolve })
      return { data: { places: [{ name: 'Pizza am Markt', slug: 'pizza-am-markt' }], dishes: [] } }
    },
  })
  try {
    const input = () => screen.byTestID('native-search-hub-input')!
    screen.type(input(), 'pizza')
    await screen.waitFor(() => screen.texts().includes('Pizza am Markt'), 'the first search shows its suggestion')
    expect(searches).toEqual(['?q=pizza&market=nordrhein-westfalen'])

    screen.type(input(), 'suppe')
    await screen.waitFor(() => Boolean(complete), 'the second search is in flight')
    expect(screen.texts()).not.toContain('Pizza am Markt')
    screen.type(input(), '')
    complete!({ data: { places: [{ name: 'Suppenküche', slug: 'suppenkueche' }], dishes: [] } })

    screen.type(input(), 'pizzas')
    await screen.waitFor(() => searches.includes('?q=pizzas&market=nordrhein-westfalen')
      && screen.texts().includes('Pizza am Markt'), 'the current search shows its own suggestion')
    expect(screen.texts()).not.toContain('Suppenküche')
  }
  finally {
    complete?.({ data: { places: [], dishes: [] } })
    screen.unmount()
  }
})

test('native Search distinguishes unavailable suggestions from an empty result', async () => {
  const compiled = await compileNativeBundle({
    screens: { Search: join(process.cwd(), 'resources/native/Search.stx') },
    initialScreen: 'Search',
    root: process.cwd(),
  })
  const queries: string[] = []
  const screen = mountNativeScreen(compiled.code, 'Search', {
    params: { region: 'wuppertal' },
    snapshots: { 'tipami-language': 'de' },
    api(path) {
      const url = new URL(path, 'https://tipami.test')
      if (url.pathname !== '/api/search/typeahead')
        return { data: { orderAgain: [], dishesYoullLove: [], topCategories: [] } }
      queries.push(url.searchParams.get('q') ?? '')
      return queries.length === 1 ? status(503, {}) : { data: { places: [], dishes: [] } }
    },
  })
  try {
    const input = () => screen.byTestID('native-search-hub-input')!
    screen.type(input(), '   ')
    screen.press(input(), 'onSubmitEditing')
    await screen.settle()
    expect(screen.opened).toEqual([])

    screen.type(input(), '  Pizza  ')
    await screen.waitFor(() => screen.texts().includes('Suchvorschläge sind derzeit nicht verfügbar.'), 'German Search explains the error')
    expect(screen.texts()).not.toContain('Keine passenden Vorschläge.')
    screen.press(screen.byTestID('native-search-retry')!)
    await screen.waitFor(() => screen.texts().includes('Keine passenden Vorschläge.'), 'Retry distinguishes the empty successful response')
    expect(queries).toEqual(['Pizza', 'Pizza'])
    expect(screen.byTestID('native-search-retry')).toBeUndefined()

    screen.press(screen.byTestID('native-search-full-results')!)
    await screen.waitFor(() => screen.opened.includes('/discover?region=wuppertal&q=Pizza'), 'full results retain the selected region and trimmed query')
  }
  finally {
    screen.unmount()
  }
})

describe('prepared native tabs', () => {
  test('Discover puts the cart above Android tabs and beside iOS tabs', async () => {
    const compiled = await compileNativeBundle({
      screens: { Discover: join(process.cwd(), 'resources/native/Discover.stx') },
      initialScreen: 'Discover',
      root: process.cwd(),
    })
    for (const [platform, layout] of [['android', 'horizontal'], ['ios', 'beside']] as const) {
      const screen = mountNativeScreen(compiled.code, 'Discover', { platform, api: () => ({ data: [] }) })
      try {
        await screen.waitFor(() => screen.bars.some(options => options.tabAccessory?.path === '/carts'), 'Discover shows its cart action')
        expect(screen.bars.find(options => options.tabAccessory)?.tabAccessory).toMatchObject({
          path: '/carts',
          layout,
          accessibilityLabel: 'Carts',
        })
      }
      finally {
        screen.unmount()
      }
    }
  }, 30_000)

  test('Home keeps one menu and one catalog load per visit, even if the last visit is still loading', async () => {
    const compiled = await compileNativeBundle({
      screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
      initialScreen: 'Home',
      root: process.cwd(),
    })
    for (const platform of ['ios', 'android'] as const) {
      const first = Promise.withResolvers<{ data: unknown[] }>()
      let loads = 0
      const screen = mountNativeScreen(compiled.code, 'Home', {
        platform,
        appURL: 'https://tipami.org',
        apiBase: 'https://tipami.org',
        api(path) {
          if (!path.startsWith('/api/businesses?'))
            return { data: [] }
          if (++loads === 1)
            return first.promise
          return { data: [{ name: 'Fresh Kitchen', slug: 'fresh', type: 'restaurant', isPartner: true }] }
        },
      })
      const dockWrites = () => screen.bars.filter(options => options.tabAccessory)
      try {
        await screen.waitFor(() => loads === 1 && dockWrites().length > 0, 'Home starts the catalog and mounts its dock')
        await screen.settle()
        const tabWrites = () => screen.bars.filter(options => options.tabItem).length
        const initialTabs = tabWrites()
        expect(initialTabs).toBeGreaterThan(0)
        expect(dockWrites()).toHaveLength(1)
        screen.appear()
        await screen.settle()
        expect(loads).toBe(1)
        expect(tabWrites()).toBe(initialTabs)
        expect(dockWrites()).toHaveLength(1)

        screen.disappear()
        screen.appear()
        await screen.waitFor(() => screen.texts().includes('Fresh Kitchen'), 'returning starts a fresh request')
        first.resolve({ data: [] })
        await screen.settle()
        expect(loads).toBe(2)
        expect(screen.texts()).toContain('Fresh Kitchen')
        screen.keepSnapshot('tipami-language', 'de')
        await screen.settle()
        expect(tabWrites()).toBeGreaterThan(initialTabs)
        if (platform === 'ios') {
          const menu = dockWrites().at(-1)?.tabAccessory?.leading?.menu
          expect(menu).toContainEqual(expect.objectContaining({ path: '/orders', title: 'Bestellungen' }))
          expect(menu).toContainEqual(expect.objectContaining({ path: '/account', title: 'Konto' }))
        }
      }
      finally {
        first.resolve({ data: [] })
        screen.unmount()
      }
    }
  }, 30_000)

  test.each(['Home', 'Discover', 'Saved', 'Orders'] as const)('%s ignores a late cart count after switching buyers', async (name) => {
    const compiled = await compileNativeBundle({
      screens: { [name]: join(process.cwd(), `resources/native/${name}.stx`) },
      initialScreen: name,
      root: process.cwd(),
    })
    const origin = 'https://tipami.org'
    const sessionTokenKey = `tipami.session:${origin}`
    const oldCart = Promise.withResolvers<string>()
    let reading = false
    const screen = mountNativeScreen(compiled.code, name, {
      platform: 'ios',
      appURL: origin,
      apiBase: origin,
      sessionTokenKey,
      secureStorage: { [sessionTokenKey]: 'fixture:first' },
      native(module, method, args) {
        if (module !== 'SecureStorage' || method !== 'get')
          return
        if (args[0] === `tipami.carts.index:${origin}:session:first`) {
          reading = true
          return oldCart.promise
        }
        if (args[0] === `tipami.carts.index:${origin}:session:second`)
          return JSON.stringify([{ slug: 'fixture-kitchen', itemCount: 2 }])
      },
      api: () => ({ data: [] }),
    })
    const cart = () => screen.bars.filter(options => options.tabAccessory).at(-1)?.tabAccessory
    try {
      await screen.waitFor(() => reading, 'first buyer cart read starts')
      screen.setSessionToken('fixture:second')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => cart()?.badge === '2', 'second buyer has two items')
      oldCart.resolve(JSON.stringify([{ slug: 'fixture-kitchen', itemCount: 9 }]))
      await screen.settle()
      expect(cart()).toMatchObject({ badge: '2', accessibilityLabel: 'Carts, 2' })
      for (const [locale, title] of [['nl', 'Winkelwagens'], ['de', 'Warenkörbe']] as const) {
        screen.keepSnapshot('tipami-language', locale)
        await screen.settle()
        expect(cart()?.accessibilityLabel).toBe(`${title}, 2`)
      }
      screen.setSessionToken(null)
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: false })
      await screen.settle()
      expect(cart()?.badge).toBeFalsy()
      expect(cart()?.accessibilityLabel).toBe('Warenkörbe')
    }
    finally {
      oldCart.resolve('[]')
      screen.unmount()
    }
  }, 30_000)

  test('Home gives Android tabs the full dock width and keeps the iOS search dock', async () => {
    const compiled = await compileNativeBundle({
      screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
      initialScreen: 'Home',
      root: process.cwd(),
    })
    for (const platform of ['android', 'ios'] as const) {
      const screen = mountNativeScreen(compiled.code, 'Home', { platform, api: () => ({ data: [] }) })
      try {
        await screen.waitFor(() => screen.bars.some(options => options.tabAccessory?.path === '/carts'), 'Home shows its cart action')
        expect(screen.bars.find(options => options.tabAccessory?.path === '/carts')?.tabAccessory).toMatchObject(platform === 'android'
          ? { layout: 'horizontal', path: '/carts', title: 'Carts', symbol: 'cart.fill' }
          : {
              layout: 'searchBar',
              replacesTabBar: true,
              path: '/carts',
              title: 'Carts',
              leading: { path: '/discover?region=los-angeles' },
              search: { placeholder: 'Search' },
            })
      }
      finally {
        screen.unmount()
      }
    }
  }, 30_000)

  const tabs = [
    ['Home', 'native-home-scroll', '/api/businesses?'],
    ['Discover', 'native-discover-scroll', '/api/businesses?'],
    ['Saved', 'native-saved-scroll', '/api/saved'],
    ['Orders', 'native-orders-scroll', '/api/orders/mine'],
    ['Account', 'native-account-scroll', '/api/account'],
  ] as const
  const origin = 'https://tipami.example.invalid'
  let bundle: ReturnType<typeof compileNativeBundle> | undefined

  for (const [name, scrollId, expectedPath] of tabs) {
    test(`${name} loads its data when it comes into view`, async () => {
      bundle ??= compileNativeBundle({
        screens: Object.fromEntries(tabs.map(([tab]) => [tab, join(process.cwd(), 'resources/native', `${tab}.stx`)])),
        initialScreen: 'Home',
        root: process.cwd(),
        minify: true,
      })
      let visitorReads = 0
      let loads = 0
      const result = { data: [], total: 0, nextOffset: null }
      const initial = Promise.withResolvers<typeof result>()
      const pulled = Promise.withResolvers<typeof result>()
      const { code } = await bundle
      const screen = mountNativeScreen(code, name, {
        appURL: origin,
        apiBase: origin,
        globals: { __stxNativeFocused: false },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor') {
            visitorReads++
            return 'preparedtabfixture'
          }
        },
        api(path) {
          if (path.startsWith(expectedPath)) {
            loads++
            if (loads === 1)
              return initial.promise
            if (loads === 2)
              return pulled.promise
          }
          return result
        },
      })
      try {
        await screen.waitFor(() => Boolean(screen.byTestID(scrollId)), `${name} prepares its hidden view`)
        if (name === 'Discover')
          screen.newParams({ region: 'wuppertal', fulfilment: 'delivery', q: 'Sushi & Ramen' })
        if (name !== 'Orders')
          screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
        await screen.settle()
        expect(screen.requests).toEqual([])
        expect(visitorReads).toBe(0)
        expect(screen.byTestID(scrollId)?.props.refreshing).toBe(false)
        screen.appear()
        await screen.waitFor(() => screen.requests.some(request => request.startsWith(`GET ${expectedPath}`)), `${name} loads on appearance`)
        expect(screen.byTestID(scrollId)?.props.refreshing).toBe(false)
        expect(visitorReads).toBeGreaterThan(0)
        initial.resolve(result)
        await screen.settle()
        screen.press(screen.byTestID(scrollId)!, 'onRefresh')
        await screen.waitFor(() => loads === 2 && screen.byTestID(scrollId)?.props.refreshing === true, `${name} shows progress for the pull gesture`)
        screen.press(screen.byTestID(scrollId)!, 'onRefresh')
        await screen.settle()
        expect(loads).toBe(2)
        pulled.resolve(result)
        await screen.waitFor(() => screen.byTestID(scrollId)?.props.refreshing === false, `${name} stops refreshing after the request`)
        if (name === 'Discover') {
          const firstSearch = screen.requests.find(request => request.startsWith('GET /api/businesses?'))
          expect(firstSearch).toContain('lat=51.2562')
          expect(firstSearch).toContain('radius=20000')
          expect(firstSearch).toContain('fulfilment=delivery')
          expect(firstSearch).toContain('q=Sushi%20%26%20Ramen')
          screen.newParams({ region: 'gescher', fulfilment: 'pickup' })
          await screen.waitFor(() => screen.requests.some(request => request.includes('lat=51.9556')
            && request.includes('lng=7.0053') && request.includes('radius=18000')
            && request.includes('fulfilment=pickup') && !request.includes('&q=')), 'the open Discover tab applies a new route')
        }
      }
      finally {
        screen.unmount()
      }
    }, 75_000)
  }
})

test('Home displays the public directory without creating a guest session', async () => {
  const origin = 'https://tipami.example.invalid'
  const { code } = await compileNativeBundle({
    screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
    initialScreen: 'Home',
    root: process.cwd(),
  })
  const visitorWrites: unknown[] = []
  const { promise: placesReady, resolve: finishLoading } = Promise.withResolvers<void>()
  const { promise: surplusReady, resolve: finishSurplus } = Promise.withResolvers<{ data: unknown[] }>()
  let requestedSurplus = false
  const screen = mountNativeScreen(code, 'Home', {
    appURL: origin,
    apiBase: origin,
    native(module, method, args) {
      if (module === 'SecureStorage' && (method === 'set' || method === 'setIfAbsent') && args[0] === 'tipami.visitor')
        visitorWrites.push(args[1])
    },
    async api(path, request) {
      // Home's public reads must not carry a guest token.
      expect(request.headers?.['X-Visitor']).toBeUndefined()
      if (path.startsWith('/api/activity?'))
        return { data: { items: [], nextOffset: null } }
      if (path.startsWith('/api/surplus?')) {
        requestedSurplus = true
        return surplusReady
      }
      if (!path.startsWith('/api/businesses?'))
        return { data: [] }
      await placesReady
      return { data: [{ name: 'Fixture Kitchen', slug: 'fixture-kitchen', isPartner: true, type: 'restaurant' }] }
    },
  })
  try {
    await screen.waitFor(() => Boolean(screen.byTestID('native-home-loading')), 'Home shows the loading skeleton while places are requested')
    await screen.waitFor(() => requestedSurplus, 'Home starts loading rescue bags')
    finishLoading()
    await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), 'Home displays the public restaurant while rescue bags are pending')
    expect(screen.byTestID('native-home-loading')).toBeUndefined()
    finishSurplus({ data: [{
      id: 5, businessSlug: 'fixture-kitchen', businessName: 'Fixture Kitchen', title: 'Evening rescue bag',
      rescuePriceCents: 650, savingsPercent: 40, currency: 'usd', pickupStart: '17:30', pickupEnd: '19:00', quantityRemaining: 2,
    }] })
    await screen.waitFor(() => screen.texts().includes('Evening rescue bag'), 'the late rescue bag still appears')
    expect(visitorWrites).toEqual([])
  }
  finally {
    finishLoading()
    finishSurplus({ data: [] })
    screen.unmount()
  }
}, 30_000)

test('Home switches the catalog and dock shortcuts to the selected market', async () => {
  const { code } = await compileNativeBundle({
    screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
    initialScreen: 'Home',
    root: process.cwd(),
  })
  let wuppertalReads = 0
  const screen = mountNativeScreen(code, 'Home', {
    platform: 'ios',
    api(path) {
      const url = new URL(path, 'https://tipami.test')
      if (url.pathname === '/api/businesses') {
        if (url.searchParams.get('lat') === '51.2562') {
          if (++wuppertalReads === 1)
            return status(503, {})
          return { data: [{ slug: 'wuppertal-fixture', name: 'Wuppertal Fixture Kitchen', isPartner: true }] }
        }
        return { data: [{ slug: 'la-fixture', name: 'Los Angeles Fixture Kitchen', isPartner: true }] }
      }
      if (url.pathname === '/api/discover/dine-out' && url.searchParams.get('region') === 'los-angeles')
        return { data: [{ slug: 'la-dine', name: 'Los Angeles Fixture Dining Room', currency: 'usd' }] }
      return { data: [] }
    },
  })
  try {
    await screen.waitFor(() => screen.texts().includes('Los Angeles Fixture Kitchen')
      && screen.texts().includes('Los Angeles Fixture Dining Room'), 'the starting market is visible')
    const wuppertal = () => screen.byTestID('native-home-region-wuppertal')!
    screen.press(wuppertal())
    await screen.waitFor(() => Boolean(screen.byTestID('native-home-retry')), 'the new market has a retry after failure')
    expect(wuppertal().props.accessibilityState).toMatchObject({ selected: true })
    expect(screen.texts()).not.toContain('Los Angeles Fixture Kitchen')
    expect(screen.texts()).not.toContain('Los Angeles Fixture Dining Room')
    const accessory = screen.floatingAction()
    expect(accessory?.leading?.path).toBe('/discover?region=wuppertal')
    expect(accessory?.leading?.menu?.map(item => item.path).slice(0, 3)).toEqual([
      '/discover?region=wuppertal',
      '/discover?region=wuppertal&rescue=1',
      '/community?region=wuppertal',
    ])
    screen.press(screen.byTestID('native-home-retry')!)
    await screen.waitFor(() => screen.texts().includes('Wuppertal Fixture Kitchen'), 'retry loads the selected market')
    expect(wuppertalReads).toBe(2)
  }
  finally {
    screen.unmount()
  }
}, 30_000)

for (const [name, retryId] of [['Home', 'native-home-retry'], ['Discover', 'native-discover-retry']] as const) {
  test(`${name} lets a buyer retry a failed catalog request in the app language`, async () => {
    const { code } = await compileNativeBundle({
      screens: { [name]: join(process.cwd(), 'resources/native', `${name}.stx`) },
      initialScreen: name,
      root: process.cwd(),
    })
    const localizedLabels = [
      ['en-US', 'Try again', 'Pickup', "Locals' Choice"],
      ['de-DE', 'Erneut versuchen', 'Abholung', 'Von Einheimischen empfohlen'],
      ['nl-NL', 'Opnieuw proberen', 'Afhalen', 'Aanbevolen door locals'],
    ] as const
    for (const [locale, label, pickup, locals] of localizedLabels) {
      const catalogRequests: string[] = []
      const recovered = Promise.withResolvers<void>()
      const screen = mountNativeScreen(code, name, {
        appURL: 'https://tipami.example.invalid',
        apiBase: 'https://tipami.example.invalid',
        globals: { navigator: { languages: [locale], language: locale } },
        params: { region: 'wuppertal', fulfilment: 'pickup', partners: '1' },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
            return 'retrynativefixture'
        },
        async api(path) {
          if (!path.startsWith('/api/businesses?'))
            return { data: [] }
          catalogRequests.push(path)
          if (catalogRequests.length < 3)
            return status(503, { error: 'Catalog unavailable' })
          await recovered.promise
          return { data: [{ id: 1, name: 'Fixture Kitchen', slug: 'fixture-kitchen', isPartner: true, type: 'restaurant' }], total: 1, nextOffset: null }
        },
      })
      try {
        await screen.waitFor(() => Boolean(screen.byTestID(retryId)), `${locale} exposes Retry after the failed request`)
        expect(screen.texts()).toContain(label)
        expect(catalogRequests).toHaveLength(1)
        screen.press(screen.byTestID(retryId)!)
        await screen.waitFor(() => catalogRequests.length === 2
          && screen.byTestID(retryId) && !screen.byTestID(retryId)?.props.disabled, `${locale} restores Retry after another failure`)
        expect(screen.texts()).toContain(label)
        const retry = screen.byTestID(retryId)!
        screen.press(retry)
        await screen.waitFor(() => catalogRequests.length === 3, `${locale} requests the catalog again`)
        if (name === 'Home') {
          expect(screen.byTestID(retryId)?.id).toBe(retry.id)
          expect(screen.byTestID(retryId)?.props.disabled).toBe(true)
        }
        else {
          expect(screen.byTestID(retryId)).toBeUndefined()
        }
        recovered.resolve()
        await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), `${locale} displays the recovered catalog in place`)
        expect(screen.byTestID(retryId)).toBeUndefined()
        expect(new Set(catalogRequests).size).toBe(1)
        if (name === 'Discover') {
          const labels = screen.texts()
          expect(labels).toContain(pickup)
          expect(labels).toContain(locals)
          expect(labels.indexOf(pickup)).toBeLessThan(labels.indexOf(locals))
          expect(screen.byTestID('native-discover-pickup')?.props.accessibilityState).toEqual({ selected: true })
          expect(catalogRequests[0]).toContain('lat=51.2562')
          expect(catalogRequests[0]).toContain('fulfilment=pickup')
          expect(catalogRequests[0]).toContain('partners_only=1')
        }
      }
      finally {
        recovered.resolve()
        screen.unmount()
      }
    }
  }, 30_000)
}

test('mobile builds use the configured app URL and default to the hosted storefront', () => {
  const cases = [
    { input: undefined, expected: 'https://tipami.org/' },
    { input: 'https://tipami.example.invalid', expected: 'https://tipami.example.invalid/' },
    { input: 'http://localhost:47217', expected: 'http://localhost:47217/' },
    { input: 'tipami.localhost', expected: 'https://tipami.localhost/' },
  ]
  for (const { input, expected } of cases) {
    const env = { ...process.env }
    if (input === undefined)
      delete env.APP_URL
    else
      env.APP_URL = input

    const result = Bun.spawnSync([
      process.execPath,
      '--no-env-file',
      '-e',
      "import mobile from './config/mobile.ts'; console.log(JSON.stringify([mobile.ios.url, mobile.android.url]))",
    ], { env })
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual([expected, expected])
  }
})

test('iOS asks for each permission in German and Dutch as well as English', () => {
  const english = mobile.ios.usageDescriptions ?? {}
  const localized = toCraftIosConfig(mobile.ios).localizedUsageDescriptions as Record<string, Record<string, string>>
  expect(Object.keys(localized).sort()).toEqual(['de', 'nl'])
  for (const [language, copy] of Object.entries(localized)) {
    expect(Object.keys(copy).sort()).toEqual(Object.keys(english).sort())
    for (const [key, sentence] of Object.entries(copy)) {
      expect(sentence.trim(), `${language} ${key}`).not.toBe('')
      expect(sentence, `${language} ${key}`).not.toBe(english[key])
    }
  }
})

test('the offline fallback contains its stylesheet and each language without external files', async () => {
  const rendered = await renderMobileFallback()
  const retryLabels = { en: 'Try again', de: 'Erneut versuchen', nl: 'Opnieuw proberen' }

  for (const locale of site.i18n.locales) {
    expect(rendered).toContain(`<section id="${locale}" lang="${locale}"`)
    expect(rendered).toContain(`href="#${locale}"`)
    const section = rendered.split(`<section id="${locale}"`)[1]?.split('</section>', 1)[0]
    expect(section).toContain(`href="/.craft/retry">${retryLabels[locale]}</a>`)
  }

  expect(rendered).toContain('.offline-language:not([data-default]):not(:target)')
  expect(rendered).not.toContain('<link')
  expect(rendered).not.toContain('<script')
  expect(rendered).toBe(await Bun.file(mobileFallbackPage).text())
  // The browser Retry link reloads the requested URL, including its query.
  const browser = await renderMobileFallback('browser')
  expect(browser).toBe(rendered.replaceAll('href="/.craft/retry"', 'href=""'))
  expect(browser).toBe(await Bun.file(browserFallbackPage).text())
})

test('the platform icon uses the shared Tipami artwork', async () => {
  const icon = await renderMobileAppIcon()
  expect(icon.equals(await Bun.file(mobileAppIcon).bytes())).toBe(true)
  // The website's home screen icon is the same artwork, at the size iOS asks for.
  expect((await renderMobileAppIcon(180)).equals(await Bun.file(touchIcon).bytes())).toBe(true)
})

test('the mark is one shape in every file that carries it', async () => {
  const files = ['tipami.svg', 'tipami-mark.svg', 'tipami-app.svg']
  const shapes = await Promise.all(files.map(async (file) => {
    const svg = await Bun.file(new URL(`../../public/images/logos/${file}`, import.meta.url)).text()
    return /fill-rule="evenodd" d="([^"]+)"/.exec(svg)?.[1]
  }))

  // Redrawn in one and not the others, the app, the tab and the header would stop matching.
  expect(shapes[0]).toBeTruthy()
  expect(new Set(shapes).size).toBe(1)
})
