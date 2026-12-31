import type { NativeNode } from '@stacksjs/stx/native/testing'
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { isNativeVisible, mountNativeScreen } from '../support/native-screen'
import { status } from '@stacksjs/stx/native/testing'
import { SESSION_SNAPSHOT, createNativeApi } from '../../resources/functions/native-api'
import { nativeCheckout } from '../../resources/lib/native-checkout'
import { expectReadableAction } from '../support/native-contrast'

/**
 * Timers a screen sets, held instead of run when `holds(delay)` says so.
 * `elapse(ms)` lets that much time pass for them: each held timeout that falls
 * due runs once, each held interval runs once per period. `pending()` counts
 * what is still held. Everything else runs on the real clock.
 */
function manualTimers(holds: (delay: number) => boolean) {
  const held = new Map<number, { delay: number, repeat: boolean, run: () => void }>()
  let next = -1
  function hold(callback: () => void, delay: number, repeat: boolean): number {
    const id = next--
    held.set(id, { delay, repeat, run: callback })
    return id
  }
  function release(timer: ReturnType<typeof setTimeout> | number | undefined, real: (timer: any) => void): void {
    if (typeof timer === 'number' && timer < 0)
      held.delete(timer)
    else
      real(timer)
  }
  return {
    globals: {
      setTimeout: (callback: () => void, delay = 0) => holds(delay) ? hold(callback, delay, false) : setTimeout(callback, delay),
      clearTimeout: (timer?: ReturnType<typeof setTimeout> | number) => release(timer, clearTimeout),
      setInterval: (callback: () => void, delay = 0) => holds(delay) ? hold(callback, delay, true) : setInterval(callback, delay),
      clearInterval: (timer?: ReturnType<typeof setInterval> | number) => release(timer, clearInterval),
    },
    pending: () => held.size,
    elapse(ms = 10 * 60_000) {
      for (const [id, timer] of [...held]) {
        if (!held.has(id) || timer.delay > ms)
          continue
        if (!timer.repeat)
          held.delete(id)
        for (let tick = 0; tick < (timer.repeat ? Math.floor(ms / Math.max(1, timer.delay)) : 1) && (held.has(id) || !timer.repeat); tick++)
          timer.run()
      }
    },
  }
}

test('native checkout asks for a ZIP code only in the market that verifies it', async () => {
  const origin = 'https://tipami.example.invalid'
  const compiled = await compileNativeBundle({
    screens: { Checkout: join(process.cwd(), 'resources/native/Checkout.stx') },
    initialScreen: 'Checkout',
    root: process.cwd(),
    minify: true,
  })

  for (const { market, street, city, zip, verifiedLine } of [
    { market: 'nordrhein-westfalen', street: 'Neumarkt 5', city: 'Wuppertal', zip: '', verifiedLine: 'Neumarkt 5' },
    { market: 'los-angeles', street: '1453 7th Street', city: 'Santa Monica', zip: '90401', verifiedLine: '1453 7th St' },
  ]) {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativeaddressfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('address-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'A Dish', labels: [], unitCents: 1000,
    }])
    const slot = '2026-12-15T19:00:00.000Z'
    let sentAddress: unknown
    const screen = mountNativeScreen(compiled.code, 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return secureStorage.get(String(args[0]))
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'A Shop', offersDelivery: true, market } } }
        if (path.endsWith('/order-times')) {
          const timeZone = market === 'los-angeles' ? 'America/Los_Angeles' : 'Europe/Berlin'
          return { data: { state: 'open', timeZone, days: [{ date: '2026-12-15', slots: [slot] }] } }
        }
        if (path === '/api/addresses/confirm') {
          sentAddress = JSON.parse(String(request.body))
          return { data: { line: verifiedLine, city, postalCode: zip, confirmationToken: 'address-confirmation' } }
        }
        return { data: [] }
      },
    })
    const button = (label: string) => screen.ofType('Pressable').find(node => node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
    const field = (placeholder: string) => screen.ofType('TextInput').find(node => node.props.placeholder === placeholder)
    const postalCode = () => field('ZIP code') ?? field('Postal code')
    try {
      await screen.waitFor(() => screen.texts().includes('A Shop') && Boolean(button('Use another address')), 'delivery checkout loads')
      screen.press(button('Use another address')!)
      await screen.settle()
      expect(Boolean(postalCode() && postalCode()?.style.display !== 'none')).toBe(market === 'los-angeles')
      expect(button('Confirm address')?.props.disabled).toBe(true)
      const streetField = screen.byTestID('native-address-street')
      const cityField = screen.byTestID('native-address-city')
      expect(streetField?.props.accessibilityLabel).toBe('Street and number')
      expect(cityField?.props.accessibilityLabel).toBe('City')
      screen.type(streetField!, street)
      screen.type(cityField!, city)
      await screen.settle()
      if (market === 'los-angeles') {
        expect(button('Confirm address')?.props.disabled).toBe(true)
        const zipField = screen.byTestID('native-address-postal-code')
        expect(zipField?.props.accessibilityLabel).toBe('ZIP code')
        screen.type(zipField!, zip)
        await screen.settle()
      }
      const confirm = button('Confirm address')
      expect(confirm).toBeDefined()
      expect(Boolean(confirm!.props.disabled)).toBe(false)
      screen.press(confirm!)
      const label = `${verifiedLine}, ${city}${zip ? ` ${zip}` : ''}`
      await screen.waitFor(() => screen.texts().includes(label), 'the confirmed address uses the registry result')
      expect(sentAddress).toEqual({ businessSlug: 'a-shop', line: street, city, postalCode: zip })
      const schedule = screen.byTestID('native-checkout-time-schedule')!
      expect(schedule.props.accessibilityRole).toBe('button')
      expect(schedule.props.accessibilityLabel).toContain('Schedule, Earliest:')
      expect(screen.byTestID('native-checkout-time-priority')?.props.accessibilityLabel).toContain('Priority')
      screen.press(schedule)
      await screen.waitFor(() => isNativeVisible(screen, 'native-schedule-sheet'), 'the delivery schedule opens')
      screen.press(screen.byTestID(`native-schedule-slot-${slot}`)!)
      await screen.waitFor(() => screen.byTestID('native-schedule-save')?.props.disabled === false, 'the delivery slot is selectable')
      screen.press(screen.byTestID('native-schedule-save')!)
      await screen.waitFor(() => screen.byTestID('native-checkout-time-schedule')?.props.accessibilityState?.selected === true, 'the scheduled delivery is selected')
      expect(isNativeVisible(screen, 'native-schedule-sheet')).toBe(false)
      expect(screen.texts()).toContain(label)
      expect(screen.byTestID('native-checkout-time-schedule')?.props.accessibilityLabel).not.toContain('Earliest:')
    }
    finally {
      screen.unmount()
    }
  }
}, 45_000)

describe('native buyer changes', () => {
  const origin = 'https://tipami.example.invalid'
  const sessionKey = `tipami.session:${origin}`
  // A checkout placed earlier on this device: its key, and the order the server says it became.
  const receiptAttemptKey = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e'
  const savedReceipt = { orderId: 7, trackingToken: 'same-paid-order', fulfilment: 'pickup', currency: 'usd', pricing: { totalCents: 600 } }
  let bundle: ReturnType<typeof compileNativeBundle> | undefined

  async function screens() {
    bundle ??= compileNativeBundle({
      screens: {
        Orders: join(process.cwd(), 'resources/native/Orders.stx'),
        Checkout: join(process.cwd(), 'resources/native/Checkout.stx'),
        PaymentReturn: join(process.cwd(), 'resources/native/PaymentReturn.stx'),
        Home: join(process.cwd(), 'resources/native/Home.stx'),
        Saved: join(process.cwd(), 'resources/native/Saved.stx'),
        Account: join(process.cwd(), 'resources/native/Account.stx'),
        Place: join(process.cwd(), 'resources/native/Place.stx'),
        Discover: join(process.cwd(), 'resources/native/Discover.stx'),
        Rate: join(process.cwd(), 'resources/native/Rate.stx'),
        Track: join(process.cwd(), 'resources/native/Track.stx'),
      },
      initialScreen: 'Orders',
      root: process.cwd(),
      minify: true,
    })
    return (await bundle).code
  }

  function visibleButton(screen: ReturnType<typeof mountNativeScreen>, label: string) {
    return screen.ofType('Pressable').find(node => node.style.display !== 'none' && node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
  }

  test('native Account retries an unavailable session and only shows sign-in after an unauthorized reply', async () => {
    let viewerStatus = 503
    const authorization: Array<string | undefined> = []
    const screen = mountNativeScreen(await screens(), 'Account', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'courier-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      api(path, request) {
        if (path !== '/api/me')
          return { data: {} }
        authorization.push(request.headers?.Authorization)
        return viewerStatus === 200 ? { data: { user: { name: 'Fixture courier' } } } : status(viewerStatus)
      },
    })

    const retry = () => screen.byTestID('native-account-retry')
    const signInVisible = () => {
      const panel = screen.byTestID('native-account-sign-in')
      return Boolean(panel && panel.style.display !== 'none')
    }
    try {
      await screen.waitFor(() => Boolean(retry()), 'Account offers a retry after the viewer endpoint returns 503')
      expect(screen.texts()).toContain('Could not load your account.')
      expect(signInVisible()).toBe(false)
      viewerStatus = 200
      screen.press(retry()!)
      await screen.waitFor(() => screen.texts().includes('Fixture courier'), 'retry restores the account with the existing token')
      expect(retry()).toBeUndefined()
      expect(signInVisible()).toBe(false)

      viewerStatus = 503
      screen.press(screen.byTestID('native-account-scroll')!, 'onRefresh')
      await screen.waitFor(() => Boolean(retry()), 'Account offers a retry when its refresh is unavailable')
      expect(screen.texts()).toContain('Fixture courier')
      expect(signInVisible()).toBe(false)

      viewerStatus = 401
      screen.press(retry()!)
      await screen.waitFor(() => signInVisible() && !retry(), 'the server confirms the operator must sign in')
      expect(screen.texts()).toContain('Sign in to Tipami')
      expect(authorization).toEqual(Array.from({ length: 4 }, () => 'Bearer courier-fixture'))
    }
    finally {
      screen.unmount()
    }
  }, 45_000)

  test('native food preferences require a complete profile and isolate changes by group and buyer', async () => {
    const profile = { dietaryTags: ['vegetarian'], allergenExclusions: ['nuts'], favoriteCuisines: ['ramen'] }
    const writes: unknown[] = []
    let reads = 0
    const late = Promise.withResolvers<{ data: typeof profile }>()
    const screen = mountNativeScreen(await screens(), 'Account', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        const first = request.headers?.Authorization === 'Bearer first-fixture'
        if (path === '/api/me')
          return { data: { user: { name: first ? 'First buyer' : 'Second buyer' } } }
        if (path !== '/api/profile')
          return { data: {} }
        if (request.method === 'POST') {
          const update = JSON.parse(String(request.body))
          writes.push(update)
          if (writes.length === 1)
            return status(503)
          if (writes.length === 3)
            return late.promise
          return { data: { ...profile, ...update } }
        }
        reads++
        if (reads === 1)
          return status(503)
        if (reads === 2)
          return { data: { dietaryTags: [] } }
        return { data: first ? profile : { ...profile, allergenExclusions: ['soy'] } }
      },
    })
    const retry = () => screen.byTestID('native-preferences-retry')
    const chip = (value: string) => screen.byTestID('native-preference-' + value)
    const selected = (value: string) => chip(value)?.props.accessibilityState?.selected
    try {
      await screen.waitFor(() => Boolean(retry()), 'failed preferences can be retried')
      expect(chip('allergens-nuts')).toBeUndefined()
      screen.press(retry()!)
      await screen.waitFor(() => reads === 2 && Boolean(retry()), 'incomplete preferences are unavailable')
      expect(writes).toEqual([])
      screen.press(retry()!)
      await screen.waitFor(() => selected('allergens-nuts') === true, 'saved exclusions return')
      screen.press(chip('favoriteCuisines-coffee')!)
      await screen.waitFor(() => screen.texts().includes('Could not save that change. Tap the preference again to retry.'), 'failed write is visible')
      expect(selected('favoriteCuisines-coffee')).toBe(false)
      screen.press(chip('favoriteCuisines-coffee')!)
      await screen.waitFor(() => selected('favoriteCuisines-coffee') === true, 'retry confirms the change')
      expect(writes).toEqual(Array.from({ length: 2 }, () => ({ favoriteCuisines: ['ramen', 'coffee'] })))
      expect(selected('allergens-nuts')).toBe(true)
      screen.press(screen.byTestID('native-language-de')!)
      await screen.waitFor(() => screen.texts().includes('Nüsse'), 'German allergen choices')
      screen.press(screen.byTestID('native-language-nl')!)
      await screen.waitFor(() => screen.texts().includes('Noten'), 'Dutch allergen choices')
      screen.press(chip('dietaryTags-vegan')!)
      await screen.waitFor(() => writes.length === 3, 'save started for the original buyer')
      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => selected('allergens-soy') === true, 'the second buyer sees their own choices')
      late.resolve({ data: profile })
      await screen.settle()
      expect(selected('allergens-nuts')).toBe(false)
      expect(selected('allergens-soy')).toBe(true)
      expect(chip('allergens-soy')?.props.disabled).toBe(false)
    }
    finally {
      late.resolve({ data: profile })
      screen.unmount()
    }
  }, 45_000)

  test('native Account stays usable while its public profile is loading', async () => {
    const previousProfile = Promise.withResolvers<{ data: { handle: string } }>()
    const screen = mountNativeScreen(await screens(), 'Account', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        const previous = request.headers?.Authorization === 'Bearer first-fixture'
        if (path === '/api/me')
          return { data: { user: { name: previous ? 'First buyer' : 'Second buyer' } } }
        if (path === '/api/profile')
          return previous ? previousProfile.promise : { data: { handle: 'second-buyer' } }
        return { data: {} }
      },
    })

    try {
      const profileRequests = () => screen.requests.filter(request => request.endsWith('/api/profile')).length
      const scroll = () => screen.byTestID('native-account-scroll')!
      await screen.waitFor(() => profileRequests() === 1, 'the initial profile request is pending')
      screen.press(scroll(), 'onRefresh')
      await screen.waitFor(() => profileRequests() === 2, 'the refreshed profile request is pending')
      await screen.waitFor(() => scroll().props.refreshing === false, 'account refresh completes while the profile is pending')
      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => screen.texts().includes('Second buyer'), 'the next account is shown')
      const profile = () => screen.byTestID('native-account-profile')
      await screen.waitFor(() => profile()?.style.display !== 'none' && profile(), 'the next account profile is available')
      previousProfile.resolve({ data: { handle: 'first-buyer' } })
      await screen.settle()
      screen.press(profile()!)
      expect(screen.opened).toEqual(['/people/second-buyer'])
    }
    finally {
      screen.unmount()
      previousProfile.resolve({ data: { handle: 'first-buyer' } })
    }
  }, 45_000)

  test.each([
    ['en', 'Reorder', 'Order', 'Try again', 'Could not rebuild that basket.', 'View store'],
    ['de', 'Erneut bestellen', 'Bestellung', 'Erneut versuchen', 'Warenkorb konnte nicht neu geladen werden.', 'Lokal ansehen'],
    ['nl', 'Opnieuw bestellen', 'Bestelling', 'Opnieuw proberen', 'Kon dat winkelmandje niet opnieuw opbouwen.', 'Zaak bekijken'],
  ] as const)('a failed reorder stays on the right purchase and can be retried in %s', async (locale, action, reference, retry, message, store) => {
    let attempts = 0
    const announced: string[] = []
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      snapshots: { 'tipami-language': locale },
      secureStorage: { 'tipami.visitor': 'nativebuyerfixture' },
      craft: { accessibility: { async announce(text: string) { announced.push(text) } } },
      api(path) {
        if (path === '/api/orders/mine')
          return { data: [54, 55].map(id => ({ id, businessName: 'Fixture Kitchen', businessSlug: 'fixture', status: 'DELIVERED', orderType: 'PICKUP', currency: 'eur', totalCents: 2300 })) }
        if (path === '/api/orders/54/reorder') {
          if (++attempts === 1)
            return status(locale === 'de' ? 409 : 503)
          return { data: { businessSlug: 'fixture', fulfilment: 'pickup', lines: [{ productId: 1, name: 'Soup', quantity: 1, unitPriceCents: 2300 }] } }
        }
        return { data: [] }
      },
    })
    const button = (id: number) => screen.byTestID('native-orders-reorder-' + id)!
    const label = (verb: string, id: number) => verb + ' · Fixture Kitchen · ' + reference + ' #' + id
    try {
      await screen.waitFor(() => Boolean(button(55)), 'both purchases are available')
      screen.press(button(54))
      await screen.waitFor(() => announced.length > 0 || screen.opened.length > 0, 'reorder failure resolved')
      expect(screen.opened).toEqual([])
      expect(announced).toEqual([message])
      expect(screen.texts()).toContain(message)
      expect(button(54).props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: label(retry, 54) })
      expect(button(55).props.accessibilityLabel).toBe(label(action, 55))
      expect(screen.byTestID('native-orders-store-54')?.props.accessibilityLabel).toBe(label(store, 54))
      expect(screen.byTestID('native-orders-store-55')).toBeUndefined()
      screen.press(screen.byTestID('native-orders-tab-reorder')!)
      await screen.settle()
      expect(screen.byTestID('native-orders-tab-reorder')?.props.accessibilityState?.selected).toBe(true)
      expect(screen.byTestID('native-orders-tab-all')?.props.accessibilityState?.selected).toBe(false)
      screen.press(button(54))
      await screen.waitFor(() => screen.opened.length > 0, 'retry opens the rebuilt pickup')
      expect(screen.opened).toEqual(['/checkout/fixture?fulfilment=pickup'])
      expect(screen.texts()).not.toContain(message)
      expect(attempts).toBe(2)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test.each([
    ['en', 'Reorder', 'Order', 'Try again', 'Could not rebuild that basket.', 'View store', 'Receipt', 'Rate your order', 'Track order'],
    ['de', 'Erneut bestellen', 'Bestellung', 'Erneut versuchen', 'Warenkorb konnte nicht neu geladen werden.', 'Lokal ansehen', 'Beleg', 'Bestellung bewerten', 'Bestellung verfolgen'],
    ['nl', 'Opnieuw bestellen', 'Bestelling', 'Opnieuw proberen', 'Kon dat winkelmandje niet opnieuw opbouwen.', 'Zaak bekijken', 'Bon', 'Beoordeel je bestelling', 'Bestelling volgen'],
  ] as const)('a basket storage failure stays on the affected purchase and every repeated action names its order in %s', async (locale, action, reference, retry, message, store, receipt, rateOrder, trackOrder) => {
    let failWrites = true
    const announced: string[] = []
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      snapshots: { 'tipami-language': locale },
      secureStorage: { 'tipami.visitor': 'nativebuyerfixture' },
      craft: {
        accessibility: { async announce(text: string) { announced.push(text) } },
      },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'set' && failWrites && String(args[0]) !== 'tipami.visitor')
          return false
      },
      api(path) {
        if (path === '/api/orders/mine') {
          return {
            data: [
              { id: 53, businessName: 'Fixture Kitchen', businessSlug: 'fixture', status: 'PROCESSING', orderType: 'PICKUP', trackingToken: 'trk-53', currency: 'eur', totalCents: 1900 },
              { id: 54, businessName: 'Fixture Kitchen', businessSlug: 'fixture', status: 'DELIVERED', orderType: 'PICKUP', trackingToken: 'trk-54', ratePath: '/places/fixture?rate=54', canQuickRate: true, currency: 'eur', totalCents: 2300 },
              { id: 55, businessName: 'Fixture Kitchen', businessSlug: 'fixture', status: 'DELIVERED', orderType: 'PICKUP', trackingToken: 'trk-55', ratePath: '/places/fixture?rate=55', canQuickRate: true, currency: 'eur', totalCents: 2300 },
            ],
          }
        }
        if (path === '/api/orders/54/reorder')
          return { data: { businessSlug: 'fixture', fulfilment: 'pickup', lines: [{ productId: 1, name: 'Soup', quantity: 1, unitPriceCents: 2300 }] } }
        return { data: [] }
      },
    })
    const label = (verb: string, id: number) => verb + ' · Fixture Kitchen · ' + reference + ' #' + id
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-orders-reorder-55')), 'orders are rendered')
      // Repeated actions across purchases from the same restaurant stay distinct for screen readers.
      expect(screen.byTestID('native-orders-track-53')?.props.accessibilityLabel).toBe(label(trackOrder, 53))
      expect(screen.byTestID('native-orders-receipt-54')?.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: label(receipt, 54) })
      expect(screen.byTestID('native-orders-receipt-55')?.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: label(receipt, 55) })
      expect(screen.byTestID('native-orders-rate-54')?.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: label(rateOrder, 54) })
      expect(screen.byTestID('native-orders-rate-55')?.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: label(rateOrder, 55) })
      expect(screen.byTestID('native-orders-filter-all')?.props).toMatchObject({ accessibilityRole: 'button', accessibilityState: { selected: true } })

      // Storage write fails after a 200 reorder response: stays on order #54 with polite live region and retry/store controls.
      screen.press(screen.byTestID('native-orders-reorder-54')!)
      await screen.waitFor(() => announced.length > 0 || screen.opened.length > 0, 'storage failure handled')
      expect(screen.opened).toEqual([])
      expect(announced).toEqual([message])
      expect(screen.byTestID('native-orders-reorder-error-54')?.props.accessibilityLiveRegion).toBe('polite')
      expect(screen.byTestID('native-orders-reorder-error-55')).toBeUndefined()
      expect(screen.byTestID('native-orders-reorder-54')?.props.accessibilityLabel).toBe(label(retry, 54))
      expect(screen.byTestID('native-orders-reorder-55')?.props.accessibilityLabel).toBe(label(action, 55))
      expect(screen.byTestID('native-orders-store-54')?.props.accessibilityLabel).toBe(label(store, 54))

      failWrites = false
      screen.press(screen.byTestID('native-orders-reorder-54')!)
      await screen.waitFor(() => screen.opened.length > 0, 'retry succeeds after storage recovers')
      expect(screen.opened).toEqual(['/checkout/fixture?fulfilment=pickup'])
      expect(screen.byTestID('native-orders-reorder-error-54')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test.each(['delivery', 'pickup', 'dine_in'])('Orders reopens checkout from %s without inventing a handoff', async (method) => {
    const fulfilment = method === 'dine_in' ? undefined : method
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { 'tipami.visitor': 'nativebuyerfixture' },
      api(path) {
        if (path === '/api/orders/mine')
          return { data: [{ id: 54, businessName: 'Fixture Kitchen', businessSlug: 'fixture', status: 'DELIVERED', orderType: method.toUpperCase(), currency: 'eur', totalCents: 2300 }] }
        if (path === '/api/orders/54/reorder')
          return { data: { businessSlug: 'fixture', fulfilment, unavailableItems: [{ name: 'Garlic bread', reason: 'Sold out' }], lines: [{ productId: 1, name: 'Soup', unitPriceCents: 1150, quantity: 2, modifierIds: [4, 4], modifierNames: ['Tofu', 'Tofu'], notes: 'No onions' }] } }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-orders-reorder-54')), 'Orders offers reorder')
      screen.press(screen.byTestID('native-orders-reorder-54')!)
      await screen.waitFor(() => screen.opened.length > 0, 'reorder opens checkout')
      expect(screen.opened).toEqual([fulfilment ? `/checkout/fixture?fulfilment=${fulfilment}` : '/checkout/fixture'])
      const checkout = mountNativeScreen(await screens(), 'Checkout', {
        appURL: origin,
        apiBase: origin,
        sessionTokenKey: sessionKey,
        secureStorage: screen.secureStorage,
        params: { slug: 'fixture', ...(fulfilment ? { fulfilment } : {}) },
        api(path) {
          if (path.endsWith('/menu'))
            return { data: { business: { name: 'Fixture Kitchen', offersPickup: true, offersDelivery: true, currency: 'eur' } } }
          if (path.endsWith('/order-times'))
            return { data: { state: 'open', days: [] } }
          if (path === '/api/orders/quote')
            return { data: { subtotalCents: 2300, totalCents: 2300 } }
          return { data: [] }
        },
      })
      try {
        await checkout.waitFor(() => checkout.texts().includes('Fixture Kitchen'), 'checkout restores the reordered basket')
        expect(checkout.byTestID('native-checkout-fulfilment-' + (fulfilment ?? 'pickup'))?.props.accessibilityState?.selected).toBe(true)
        expect(isNativeVisible(checkout, 'native-checkout-reorder-unavailable')).toBe(true)
        expect(checkout.texts()).toContain('These items could not be added: Garlic bread')
        if (method === 'pickup') {
          await checkout.settle()
          checkout.press(checkout.byTestID('native-quote-order')!)
          await checkout.waitFor(() => isNativeVisible(checkout, 'native-checkout-summary'), 'pickup review')
          checkout.press(checkout.byTestID('native-checkout-summary')!)
          await checkout.settle()
          expect(isNativeVisible(checkout, 'native-checkout-summary-lines')).toBe(true)
          expect(checkout.texts()).toEqual(expect.arrayContaining(['2×', '2× Tofu', 'No onions']))
        }
      }
      finally {
        checkout.unmount()
      }
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test.each([false, true])('Orders only offers a verification request to signed-in buyers (signed in %s)', async (signedIn) => {
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { 'tipami.visitor': 'nativebuyerfixture', ...(signedIn ? { [sessionKey]: 'unverified-account' } : {}) },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path) {
        if (path === '/api/orders/mine')
          return { data: [{ id: 54, businessName: 'Fixture Kitchen', status: 'PENDING', orderType: 'PICKUP', currency: 'eur', totalCents: 2300 }] }
        if (path === '/api/referrals')
          return { data: { signedIn, verified: false, offers: [], eligibleOrder: null, rewarded: false, minimumSubtotalCents: 2000 } }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), 'Orders displays the buyer’s history')
      screen.press(screen.byTestID('native-referrals-toggle')!)
      const message = signedIn
        ? 'Request a code to receive an email verification link.'
        : 'Sign in with a verified email address to get a code.'
      await screen.waitFor(() => screen.texts().includes(message), 'Orders explains how to qualify')
      expect(Boolean(screen.byTestID('native-referrals-create'))).toBe(signedIn)
      expect(screen.byTestID('native-referrals-input')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native Orders creates and copies a referral code, then redeems an eligible receipt', async () => {
    const offer = { currency: 'eur', rewardCents: 1000, code: null as string | null, walletBalanceCents: 0 }
    let eligibleOrder: { id: number, currency: string, businessName: string } | null =
      { id: 54, currency: 'eur', businessName: 'Fixture Kitchen' }
    const copied: unknown[] = []
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'referral-buyer-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Clipboard' && method === 'write')
          copied.push(args[0])
      },
      api(path, request) {
        if (path === '/api/orders/mine')
          return { data: [{ id: 54, businessName: 'Fixture Kitchen', status: 'PENDING', orderType: 'PICKUP', currency: 'eur', totalCents: 2300 }] }
        if (path === '/api/referrals')
          return { data: { signedIn: true, verified: true, offers: [offer], eligibleOrder, rewarded: !eligibleOrder, minimumSubtotalCents: 2000 } }
        if (path === '/api/referrals/code') {
          expect(JSON.parse(String(request.body))).toEqual({ currency: 'eur' })
          offer.code = 'TIP-FIXTURE'
          return { data: { ...offer } }
        }
        if (path === '/api/referrals/redeem') {
          expect(JSON.parse(String(request.body))).toEqual({ code: 'TIP-FRIEND', orderId: 54 })
          eligibleOrder = null
          offer.walletBalanceCents = 1000
          return { data: { rewardCents: 1000 } }
        }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), 'the current order is visible')
      screen.press(screen.byTestID('native-referrals-toggle')!)
      await screen.waitFor(() => screen.texts().includes('Order #54 at Fixture Kitchen'), 'the eligible receipt is visible')
      function orderedTexts(node: NativeNode | string): string[] {
        return typeof node === 'string' ? [node] : node.children.flatMap(orderedTexts)
      }
      const texts = orderedTexts(screen.byTestID('native-orders-scroll')!)
      expect(texts.indexOf('Fixture Kitchen')).toBeGreaterThanOrEqual(0)
      expect(texts.indexOf('Fixture Kitchen')).toBeLessThan(texts.indexOf('Referral rewards'))
      screen.press(screen.byTestID('native-referrals-create')!)
      await screen.waitFor(() => screen.texts().includes('TIP-FIXTURE'), 'the generated code is visible')
      screen.press(screen.byTestID('native-referrals-copy')!)
      await screen.waitFor(() => screen.texts().includes('Code copied'), 'the clipboard confirms completion')
      expect(copied).toEqual(['TIP-FIXTURE'])
      screen.type(screen.byTestID('native-referrals-input')!, 'TIP-FRIEND')
      await screen.waitFor(() => screen.byTestID('native-referrals-apply')?.props.disabled === false, 'the referral form is ready to submit')
      screen.press(screen.byTestID('native-referrals-apply')!)
      await screen.waitFor(() => screen.texts().includes('Credit added to both wallets.'), 'redemption updates Orders')
      expect(screen.texts()).toContain('€10.00 · Tipami credit available')
      expect(screen.byTestID('native-referrals-input')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  const buyerViews = [
    {
      name: 'Home', scroll: 'native-home-scroll', path: '/api/orders/mine',
      data: (name: string) => [{ businessName: name, status: 'PENDING', orderType: 'PICKUP', trackingToken: `track-${name}` }],
    },
    {
      name: 'Saved', scroll: 'native-saved-scroll', path: '/api/saved',
      data: (name: string) => [{ name, slug: name, type: 'restaurant' }],
    },
    {
      name: 'Account', scroll: 'native-account-scroll', path: '/api/me',
      data: (name: string) => ({ user: { name } }),
    },
  ]

  for (const view of buyerViews) {
    test(`${view.name} removes old buyer data during an account change and ignores late replies`, async () => {
      const first = 'First synthetic buyer view'
      const second = 'Second synthetic buyer view'
      const oldRefresh = Promise.withResolvers<{ data: unknown }>()
      const newLoad = Promise.withResolvers<{ data: unknown }>()
      let previousRequests = 0
      let currentRequests = 0
      const writes: Array<{ path: string, authorization?: string }> = []
      const screen = mountNativeScreen(await screens(), view.name, {
        appURL: origin,
        apiBase: origin,
        sessionTokenKey: sessionKey,
        secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get')
            return screen.secureStorage[String(args[0])] ?? null
        },
        api(path, request) {
          if (path.endsWith('/save') || path === '/logout') {
            writes.push({ path, authorization: request.headers?.Authorization })
            return path.endsWith('/save') ? status(503) : { data: {} }
          }
          if (path !== view.path)
            return { data: [] }
          if (request.headers?.Authorization === 'Bearer first-fixture')
            return ++previousRequests === 1 ? { data: view.data(first) } : oldRefresh.promise
          if (!request.headers?.Authorization)
            return { data: null }
          expect(request.headers.Authorization).toBe('Bearer second-fixture')
          currentRequests++
          return newLoad.promise
        },
      })

      try {
        await screen.waitFor(() => screen.texts().includes(first), 'first buyer data is visible')
        screen.press(screen.byTestID(view.scroll)!, 'onRefresh')
        await screen.waitFor(() => previousRequests === 2, 'first buyer refresh is pending')

        screen.setSessionToken('second-fixture')
        screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
        await screen.waitFor(() => currentRequests === 1, 'second buyer request is pending')
        expect(screen.texts()).not.toContain(first)

        newLoad.resolve({ data: view.data(second) })
        await screen.waitFor(() => screen.texts().includes(second), 'second buyer data is visible')
        oldRefresh.resolve({ data: view.data(first) })
        await screen.settle()
        expect(screen.texts()).toContain(second)
        expect(screen.texts()).not.toContain(first)

        if (view.name === 'Home') {
          const track = screen.byTestID('native-home-active-order')!
          screen.press(track)
          await screen.waitFor(() => screen.opened.length === 1, 'active buyer can track their order')
          screen.setSessionToken('third-fixture')
          screen.press(track)
          await screen.settle()
          expect(screen.opened).toEqual([`/track?code=${encodeURIComponent(`track-${second}`)}`])
        }
        if (view.name === 'Saved') {
          screen.press(visibleButton(screen, 'Remove')!)
          await screen.waitFor(() => screen.texts().includes('We couldn’t update your saved places. Try again.'), 'unsuccessful removal is explained')
          expect(screen.texts()).toContain(second)
          expect(writes).toEqual([{ path: `/api/businesses/${encodeURIComponent(second)}/save`, authorization: 'Bearer second-fixture' }])
        }
        if (view.name === 'Account') {
          const signOut = visibleButton(screen, 'Sign out')!
          screen.setSessionToken('third-fixture')
          screen.press(signOut)
          await screen.settle()
          expect(writes).toEqual([])
          expect(screen.secureStorage[sessionKey]).toBe('third-fixture')

          screen.setSessionToken('second-fixture')
          screen.press(signOut)
          await screen.waitFor(() => !screen.secureStorage[sessionKey], 'current buyer can sign out')
          expect(writes).toEqual([{ path: '/logout', authorization: 'Bearer second-fixture' }])
        }
      }
      finally {
        screen.unmount()
        oldRefresh.resolve({ data: [] })
        newLoad.resolve({ data: [] })
      }
    }, 30_000)
  }

  test('Place shows a connection error and reloads the restaurant on Retry', async () => {
    const slug = 'fixture-kitchen'
    let connected = false
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyerfixture'
      },
      api(path) {
        if (!connected)
          throw new Error('Connection interrupted')
        if (path.endsWith('/menu'))
          return { data: { business: { currency: 'usd', offersPickup: true }, sections: [] } }
        if (path === `/api/businesses/${slug}`)
          return { data: { business: { name: 'Fixture Kitchen', is_partner: true } } }
        return { data: [] }
      },
    })

    try {
      const error = 'Could not connect to Tipami. Check your connection and try again.'
      await screen.waitFor(() => screen.texts().includes(error) && Boolean(visibleButton(screen, 'Try again')),
        'Place shows the connection failure and a visible Retry action')
      connected = true
      screen.press(visibleButton(screen, 'Try again')!)
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), 'Retry loads the original restaurant')
      expect(screen.texts()).not.toContain(error)
      expect(screen.byTestID('native-retry-menu')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  for (const first of ['listing', 'menu', 'offline', 'missing', 'late menu']) {
    test(`Place previews public details without enabling ordering before verification (${first})`, async () => {
      const slug = 'fixture-kitchen'
      const listing = { data: { business: { slug, name: 'Fixture Kitchen', is_partner: true } } }
      const menu = { data: {
        business: { slug, name: 'Fixture Kitchen', currency: 'usd', offersPickup: true },
        sections: [{ name: 'Lunch', items: [{ id: 1, name: 'Tomato soup', priceCents: 850, groups: [], allergens: [] }] }],
      } }
      const details = Promise.withResolvers<typeof listing | ReturnType<typeof status>>()
      const dishes = Promise.withResolvers<typeof menu>()
      let retry = false
      let removed = false
      const screen = mountNativeScreen(await screens(), 'Place', {
        appURL: origin,
        apiBase: origin,
        params: { slug },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
            return 'nativebuyerfixture'
        },
        api(path) {
          if (path.endsWith('/menu'))
            return retry ? menu : dishes.promise
          if (path === `/api/businesses/${slug}`)
            return removed ? status(410) : retry ? listing : details.promise
          return { data: [] }
        },
      })
      try {
        const retryVisible = () => {
          const button = screen.byTestID('native-retry-place')
          return Boolean(button && button.style.display !== 'none')
        }
        const preview = () => screen.byTestID('native-place-preview')
        if (first === 'late menu') {
          details.resolve(status(404))
          await screen.waitFor(retryVisible, 'missing listing reported immediately')
          dishes.resolve(menu)
          await screen.settle()
          expect(preview()).toBeUndefined()
          return
        }
        if (first === 'listing')
          details.resolve(listing)
        else
          dishes.resolve(menu)
        await screen.waitFor(() => Boolean(preview()) && screen.texts().includes('Fixture Kitchen'), 'first response shows restaurant')
        expect(screen.texts().includes('Tomato soup')).toBe(first !== 'listing')
        expect(screen.byTestID('native-menu-item-action-1')).toBeUndefined()
        expect(screen.byTestID('native-place-group')).toBeUndefined()
        if (first === 'offline' || first === 'missing') {
          if (first === 'missing')
            details.resolve(status(404))
          else
            details.reject(new Error('Connection interrupted'))
          await screen.waitFor(retryVisible, 'listing retry is available')
          expect(Boolean(preview())).toBe(first === 'offline')
          expect(screen.byTestID('native-menu-item-action-1')).toBeUndefined()
          retry = true
          screen.press(screen.byTestID('native-retry-place')!)
        }
        details.resolve(listing)
        dishes.resolve(menu)
        await screen.waitFor(() => Boolean(screen.byTestID('native-menu-item-action-1')), 'verified menu replaces preview')
        expect(preview()).toBeUndefined()
        expect(screen.texts().filter(text => text === 'Fixture Kitchen')).toHaveLength(1)
        if (first === 'listing') {
          removed = true
          screen.appear()
          await screen.waitFor(retryVisible, 'a removed listing is reported on refresh')
          expect(screen.byTestID('native-menu-item-action-1')).toBeUndefined()
          expect(preview()).toBeUndefined()
        }
      }
      finally {
        details.resolve(listing)
        dishes.resolve(menu)
        screen.unmount()
      }
    }, 30_000)
  }

  test('Place searches dish names and preserves selected extras through localized checkout', async () => {
    const slug = 'fixture-kitchen'
    let placeUnavailable = false
    let menuUnavailable = true
    let menuEmpty = false
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      snapshots: { 'tipami-language': 'de' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyerfixture'
      },
      api(path) {
        if (path.endsWith('/menu')) {
          if (menuUnavailable)
            return status(503)
          const items = ['Bergische Kartoffelsuppe', 'Reibekuchen'].map((name, index) => ({
            id: index + 1, name, description: '', priceCents: 850, allergens: [],
            popularPresets: [
              { rank: 1, countLabel: '3 Personen', summary: 'Brot', choices: { 7: [8] } },
              { rank: 2, countLabel: '2 Personen', summary: '2× Brot', choices: { 7: [8, 8] } },
            ],
            groups: [{ id: 7, name: 'Extras', min: 0, max: 2, allowsQuantity: true, options: [{ id: 8, name: 'Brot', priceDeltaCents: 125 }] }],
          }))
          return { data: { business: { currency: 'eur', offersPickup: true, offersDelivery: true }, sections: menuEmpty ? [] : [{ name: 'Menü', items }] } }
        }
        if (path === `/api/businesses/${slug}`)
          return placeUnavailable ? status(503) : { data: { business: { name: 'Fixture Kitchen', is_partner: true, price_tier: 3, rating_average: 4.7, rating_count: 12 } } }
        return { data: [] }
      },
    })
    try {
      const menuRetry = () => screen.byTestID('native-retry-menu')
      const contains = (node: NativeNode, target: NativeNode): boolean => node.id === target.id
        || node.children.some(child => typeof child !== 'string' && contains(child, target))
      await screen.waitFor(() => Boolean(menuRetry()) && screen.texts().includes('Fixture Kitchen'),
        'a failed menu read offers its own retry on the loaded restaurant')
      expect(screen.texts()).toContain('Die Speisekarte konnte nicht geladen werden.')
      expect(contains(screen.byTestID('native-place-scroll')!, menuRetry()!)).toBe(false)
      expect(screen.texts()).not.toContain('Reibekuchen')
      menuUnavailable = false
      expectReadableAction(screen.all(), menuRetry()!, 'Erneut versuchen')
      screen.press(menuRetry()!)
      await screen.waitFor(() => screen.texts().includes('Reibekuchen'), 'retry restores the full menu')
      expect(menuRetry()).toBeUndefined()
      expect(screen.texts()).toContain('★ 4,7 (12)')
      expect(screen.texts().some(value => value.includes('€€€'))).toBe(true)
      const search = screen.byTestID('native-menu-search')!
      expect(search.props).toMatchObject({
        accessibilityLabel: 'Speisekarte durchsuchen',
        autoCorrect: false,
        autoCapitalize: 'none',
        clearButtonMode: 'always',
        returnKeyType: 'search',
      })
      const exact = 'Bergische Kartoffelsuppe'
      screen.type(search, exact)
      await screen.waitFor(() => screen.byTestID('native-menu-search')?.props.value === exact
        && screen.texts().includes(exact) && !screen.texts().includes('Reibekuchen'), 'the exact query returns only the matching dish')
      screen.type(screen.byTestID('native-menu-search')!, 'Bergische Bergische Kartoffelsuppe')
      await screen.waitFor(() => screen.texts().includes('Keine passenden Gerichte gefunden.'),
        'an unmatched query explains why the menu is empty')
      screen.type(screen.byTestID('native-menu-search')!, '')
      await screen.waitFor(() => screen.texts().includes(exact) && screen.texts().includes('Reibekuchen'), 'clearing restores the whole menu')
      expect(screen.texts()).not.toContain('Keine passenden Gerichte gefunden.')

      screen.newParams({ slug, dish: 'Reibekuchen' })
      await screen.waitFor(() => screen.byTestID('native-menu-search')?.props.value === 'Reibekuchen'
        && !screen.texts().includes(exact), 'reopening the same restaurant with a dish link applies the new query')
      expect(screen.byTestID('native-place-scroll')?.props.scrollTarget).toEqual({ id: 'native-menu-search', key: 1, animated: false })
      screen.type(screen.byTestID('native-menu-search')!, exact)
      await screen.waitFor(() => !screen.texts().includes('Reibekuchen'), 'only the selected dish is shown')
      placeUnavailable = true
      screen.appear()
      const retry = () => screen.byTestID('native-retry-place')
      await screen.waitFor(() => retry()?.style.display !== 'none' && Boolean(retry()), 'the catalog can be retried after a temporary outage')
      placeUnavailable = false
      screen.press(retry()!)
      await screen.waitFor(() => !retry() || retry()!.style.display === 'none', 'the restaurant recovers')
      expect(screen.byTestID('native-menu-search')?.props.value).toBe(exact)

      screen.newParams({ slug })
      await screen.settle()
      expect(screen.byTestID('native-menu-search')?.props.value).toBe(exact)
      const addDish = screen.byTestID('native-menu-item-action-1')!
      expect(addDish.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: 'Optionen' })
      screen.press(addDish)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'In den Warenkorb')), 'the dish confirmation is visible')
      const confirmDish = screen.byTestID('native-dish-add-cta')!
      expect(contains(screen.byTestID('native-dish-actions')!, confirmDish)).toBe(true)
      expect(screen.bars.findLast(options => 'tabBarHidden' in options)).toEqual({ tabBarHidden: true })
      await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes('8,50') === true, 'the fixed footer shows the configured price')
      const more = () => screen.byTestID('native-option-more-8')!
      const less = () => screen.byTestID('native-option-less-8')!
      expect(more().props.accessibilityLabel).toBe('Brot: eins mehr')
      expect(less().props.accessibilityLabel).toBe('Brot: eins weniger')
      const preset = (rank: number) => screen.byTestID('native-dish-preset-' + rank)!
      expect(preset(2)?.props).toMatchObject({
        accessibilityRole: 'button',
        accessibilityLabel: '#2 Bestellt (2 Personen) · 2× Brot',
        accessibilityState: { selected: false },
      })
      const marked = (rank: number) => screen.ofType('Text').some(node => node.children.includes('✓') && contains(preset(rank), node))
      expect(marked(2)).toBe(false)
      screen.press(preset(2))
      await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes('11,00') === true, 'the preset includes both portions')
      expect(marked(2)).toBe(true)
      expect(preset(2).props.accessibilityState).toEqual({ selected: true })
      expect(preset(1).props.accessibilityState).toEqual({ selected: false })
      screen.press(less())
      await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes('9,75') === true, 'one extra remains')
      expect(preset(2).props.accessibilityState).toEqual({ selected: false })
      expect(marked(2)).toBe(false)
      expect(marked(1)).toBe(true)
      expect(preset(1).props.accessibilityState).toEqual({ selected: true })
      screen.press(less())
      await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes('8,50') === true, 'the base price returns')
      expect(preset(1).props.accessibilityState).toEqual({ selected: false })
      for (const price of ['9,75', '11,00']) {
        screen.press(more())
        await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes(price) === true, 'the footer charges each extra')
      }
      expect(more().props.disabled).toBe(true)
      for (const price of ['9,75', '8,50']) {
        screen.press(less())
        await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes(price) === true, 'the footer removes one extra')
      }
      expect(less().props.disabled).toBe(true)
      screen.press(preset(2))
      const moreDish = screen.byTestID('native-dish-more')!
      const lessDish = screen.byTestID('native-dish-less')!
      expect(lessDish?.props).toMatchObject({ disabled: true, accessibilityLabel: exact + ': eins weniger' })
      expect(moreDish.props.accessibilityLabel).toBe(exact + ': eins mehr')
      screen.press(moreDish)
      await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes('22,00') === true, 'both dishes have double bread')
      screen.press(screen.byTestID('native-dish-less')!)
      await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes('11,00') === true, 'return to one configured dish')
      screen.press(confirmDish)
      const basket = () => screen.byTestID('native-review-checkout')
      await screen.waitFor(() => basket()?.props.accessibilityLabel === 'Warenkorb ansehen · 1', 'the basket action announces its localized count')
      const qty = () => screen.byTestID('native-basket-qty-1')?.children.join('')
      const subtotal = () => screen.byTestID('native-basket-subtotal')?.children.join('')
      expect(subtotal()).toContain('11,00')
      await screen.settle()
      const basketMore = screen.byTestID('native-basket-more-1')!
      expect(basketMore.props.accessibilityLabel).toBe(exact + ' · 2× Brot: eins mehr')
      expect(screen.byTestID('native-basket-less-1')!.props.accessibilityLabel).toBe(exact + ' · 2× Brot entfernen')
      for (const target of [lessDish, moreDish, basketMore, screen.byTestID('native-basket-less-1')!])
        expect(target.style).toMatchObject({ width: 44, height: 44 })
      screen.press(basketMore)
      await screen.waitFor(() => qty() === '2' && subtotal()!.includes('22,00'), 'the stepper adds one and the subtotal follows')
      await screen.settle()
      screen.press(screen.byTestID('native-basket-less-1')!)
      await screen.waitFor(() => qty() === '1', 'the stepper takes one away')

      menuUnavailable = true
      screen.appear()
      await screen.waitFor(() => menuRetry()?.props.disabled === false, 'a later failed menu read offers another retry')
      expect(qty()).toBe('1')
      menuUnavailable = false
      screen.press(menuRetry()!)
      await screen.waitFor(() => screen.byTestID('native-menu-item-action-1') !== undefined && menuRetry() === undefined,
        'the verified menu returns')
      expect(screen.byTestID('native-menu-search')?.props.value).toBe(exact)
      expect(qty()).toBe('1')
      expect(subtotal()).toContain('11,00')
      screen.press(basket()!)
      await screen.waitFor(() => isNativeVisible(screen, 'native-place-addons'), 'the basket offers add-ons before checkout')
      expect(screen.opened).not.toContain(`/checkout/${slug}`)
      expect(screen.texts()).toContain('Vervollständige deine Bestellung')
      expect(screen.byTestID('native-addon-add-2')).toBeDefined()
      expect(screen.byTestID('native-addon-add-1')).toBeUndefined()
      expect(visibleButton(screen, 'Nein danke')).toBeDefined()
      await screen.settle()
      screen.press(screen.byTestID('native-addon-add-2')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Weiter')), 'taking an add-on turns No thanks into Continue')
      await screen.settle()
      // Delivery or pickup is chosen on the store page and carried into checkout.
      expect(screen.byTestID('native-place-handoff')?.style.display).not.toBe('none')
      expect(screen.byTestID('native-place-handoff-pickup')?.props.accessibilityState).toEqual({ selected: true })
      screen.press(screen.byTestID('native-place-handoff-delivery')!)
      await screen.settle()
      screen.press(screen.byTestID('native-addons-continue')!)
      await screen.waitFor(() => screen.opened.includes(`/checkout/${slug}?fulfilment=delivery`), 'continuing opens checkout for delivery')
      const persisted: Record<string, string> = { ...screen.secureStorage, 'tipami.visitor': 'nativebuyerfixture' }
      const host = { secureStorage: { get: (key: string) => persisted[key] ?? null } }
      const checkout = nativeCheckout(createNativeApi(host, origin), host, slug)
      const saved = (await checkout.read()).basket
      expect(saved[0]?.modifierIds).toEqual([8, 8])
      expect(saved.map(({ productId, quantity, unitCents }) => ({ productId, quantity, unitCents }))).toEqual([
        { productId: 1, quantity: 1, unitCents: 1100 },
        { productId: 2, quantity: 1, unitCents: 850 },
      ])

      menuEmpty = true
      screen.appear()
      await screen.waitFor(() => screen.byTestID('native-menu-item-action-1') === undefined, 'the confirmed empty menu clears the old dishes')
      expect(menuRetry()).toBeUndefined()
      expect(screen.texts()).toContain('Fixture Kitchen')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Place retries with the current guest when the restaurant load outlives its buyer session', async () => {
    const slug = 'fixture-kitchen'
    const previousGuest = 'previousguestfixture'
    const currentGuest = 'currentguestfixture'
    const stored: Record<string, string> = {}
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const host = { secureStorage }
    const api = createNativeApi(host, origin)
    for (const guest of [currentGuest, previousGuest]) {
      stored['tipami.visitor'] = guest
      await nativeCheckout(api, host, slug).saveBasket([{
        productId: 1, quantity: 1, modifierIds: [], notes: '', key: guest, name: guest, labels: [], unitCents: 1000,
      }])
    }
    const initialRestaurant = Promise.withResolvers<{ data: object }>()
    const restaurant = { data: { business: { name: 'Fixture Kitchen', is_partner: true } } }
    let restaurantRequests = 0
    let readPreviousGuest = false
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get') {
          readPreviousGuest ||= args[0] === `tipami.checkout:${origin}:guest:${previousGuest}:${slug}`
          return secureStorage.get(String(args[0]))
        }
      },
      api(path) {
        if (path === '/api/saved')
          return { data: [] }
        if (path.endsWith('/menu'))
          return { data: { business: { currency: 'usd', offersPickup: true }, sections: [] } }
        if (path === `/api/businesses/${slug}`) {
          restaurantRequests++
          return restaurantRequests === 1 ? initialRestaurant.promise : restaurant
        }
        return { data: { reviews: [] } }
      },
    })
    try {
      // Basket storage and the restaurant request start independently.
      await screen.waitFor(() => readPreviousGuest && restaurantRequests === 1, 'the original guest’s restaurant request is in flight')
      stored['tipami.visitor'] = currentGuest
      initialRestaurant.reject(new Error('Connection interrupted'))
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Try again')), 'the interrupted load offers Retry')
      screen.press(visibleButton(screen, 'Try again')!)
      await screen.waitFor(() => screen.texts().includes(`1 × ${currentGuest}`), 'Retry loads the current guest’s basket')
      expect(restaurantRequests).toBe(2)
      expect(screen.texts()).not.toContain(`1 × ${previousGuest}`)
    }
    finally {
      initialRestaurant.resolve(restaurant)
      screen.unmount()
    }
  }, 30_000)

  test('Place ignores delayed saved and review responses and the basket from the previous shopper', async () => {
    const slug = 'fixture-kitchen'
    const previousFavorites = Promise.withResolvers<{ data: { slug: string }[] }>()
    const currentFavorites = Promise.withResolvers<{ data: { slug: string }[] }>()
    const review = (id: number, title: string) => ({ id, rating: 4, title, body: '', authorName: 'Guest', helpfulCount: 0, photos: [] })
    const previousReview = review(1, 'Previous shopper review')
    const currentReview = review(2, 'Current shopper review')
    const previousReviews = Promise.withResolvers<{ data: { reviews: (typeof previousReview)[] } }>()
    const stored = { 'tipami.visitor': 'nativebuyerfixture' } as Record<string, string>
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    for (const token of ['second-fixture', 'first-fixture']) {
      await api.saveToken(token)
      await nativeCheckout(api, { secureStorage }, slug).saveBasket([{
        productId: 1, quantity: 1, modifierIds: [], notes: '', key: token, name: token, labels: [], unitCents: 1000,
      }])
    }
    let firstLoads = 0
    let firstReviewLoads = 0
    let secondLoads = 0
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      sessionTokenKey: sessionKey,
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path === '/api/saved') {
          if (request.headers?.Authorization === 'Bearer first-fixture')
            return ++firstLoads === 1 ? { data: [{ slug }] } : previousFavorites.promise
          expect(request.headers?.Authorization).toBe('Bearer second-fixture')
          secondLoads++
          return currentFavorites.promise
        }
        if (path.endsWith('/menu')) {
          const chips = { id: 2, name: 'Chips', priceCents: 300, groups: [], allergens: [] }
          return { data: { business: { currency: 'usd', offersPickup: true }, sections: [{ name: 'Sides', items: [chips] }] } }
        }
        if (path.includes('/reviews?')) {
          if (request.headers?.Authorization === 'Bearer first-fixture')
            return ++firstReviewLoads === 1 ? { data: { reviews: [] } } : previousReviews.promise
          expect(request.headers?.Authorization).toBe('Bearer second-fixture')
          return { data: { reviews: [currentReview] } }
        }
        return { data: { business: { name: 'Fixture Kitchen', is_partner: true } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('1 × first-fixture') && screen.texts().includes('Saved'), 'first buyer sees their saved state and basket')
      screen.press(screen.byTestID('native-place-scroll')!, 'onRefresh')
      await screen.waitFor(() => firstLoads === 2 && firstReviewLoads === 2, 'first buyer refresh is pending')
      screen.press(screen.byTestID('native-review-checkout')!)
      await screen.waitFor(() => isNativeVisible(screen, 'native-place-addons'), 'the first buyer sees optional add-ons')
      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => secondLoads === 1, 'second buyer refresh is pending')
      expect(screen.texts()).not.toContain('Saved')
      expect(screen.texts()).not.toContain('1 × first-fixture')
      expect(visibleButton(screen, 'Save')?.props.disabled).toBe(true)
      await screen.waitFor(() => screen.texts().includes('1 × second-fixture')
        && !isNativeVisible(screen, 'native-place-addons'), 'the second buyer gets their basket before favorites arrive')
      expect(visibleButton(screen, 'Save')?.props.disabled).toBe(true)
      currentFavorites.resolve({ data: [] })
      await screen.waitFor(() => visibleButton(screen, 'Save')?.props.disabled === false, 'Save enables after the current favorites arrive')
      screen.press(screen.byTestID('native-place-tab-about-button')!)
      await screen.waitFor(() => screen.texts().includes(currentReview.title), 'second buyer sees their review response')
      previousFavorites.resolve({ data: [{ slug }] })
      previousReviews.resolve({ data: { reviews: [previousReview] } })
      await screen.settle()
      expect(screen.texts()).toContain(currentReview.title)
      expect(screen.texts()).not.toContain(previousReview.title)
      screen.press(screen.byTestID('native-place-tab-menu-button')!)
      await screen.waitFor(() => screen.texts().includes('1 × second-fixture'), 'second buyer sees their basket on Menu')
      expect(screen.texts()).not.toContain('1 × first-fixture')
      expect(screen.texts()).not.toContain('Saved')
      screen.press(screen.byTestID('native-basket-less-1')!)
      await screen.waitFor(() => !screen.texts().includes('1 × second-fixture'), 'second buyer can edit their basket')
      const currentHost = { secureStorage: { get: (key: string) => screen.secureStorage[key] ?? null } }
      const currentApi = createNativeApi(currentHost, origin)
      expect((await nativeCheckout(currentApi, currentHost, slug).read()).basket).toEqual([])
    }
    finally {
      screen.unmount()
      previousFavorites.resolve({ data: [] })
      currentFavorites.resolve({ data: [] })
      previousReviews.resolve({ data: { reviews: [] } })
    }
  }, 30_000)

  test('Saved creates private lists by default and offers explicit publication', async () => {
    const submissions: Array<{ title: string, isPublic: boolean }> = []
    const choices = [false, true, false]
    const saves = choices.map(() => Promise.withResolvers<{ data: { slug: string } }>())
    const screen = mountNativeScreen(await screens(), 'Saved', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      api(path, request) {
        if (path === '/api/lists' && request.method === 'POST') {
          submissions.push(JSON.parse(String(request.body)))
          return saves[submissions.length - 1].promise
        }
        return { data: [] }
      },
    })
    const publication = () => screen.byTestID('native-saved-list-public')!
    try {
      await screen.waitFor(() => visibleButton(screen, 'New list') !== undefined, 'the buyer can create a list')
      for (const [index, isPublic] of choices.entries()) {
        screen.press(screen.byTestID('native-saved-new-list')!)
        await screen.settle()
        expect(publication().props.accessibilityState).toEqual({ checked: false })
        if (isPublic)
          screen.press(publication())
        const title = `List ${index + 1}`
        const submit = () => screen.byTestID('native-saved-list-submit')!
        const input = () => screen.byTestID('native-list-title-input')!
        screen.type(input(), title)
        await screen.waitFor(() => submit().props.disabled === false, 'the new list is ready to submit')
        expect(publication().props.accessibilityState).toEqual({ checked: isPublic })
        screen.press(submit())
        await screen.waitFor(() => submissions.length === index + 1 && submit().props.disabled === true, 'the list is saving')
        expect(submissions[index]).toEqual({ title, isPublic })
        expect(input().props.value).toBe(title)

        saves[index].resolve({ data: { slug: `list-${index + 1}` } })
        await screen.waitFor(() => input().props.value === '', 'the saved draft cleared')
        expect(submit().props.disabled).toBe(true)
      }
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Saved keeps each market’s currency while its ratings follow the selected language', async () => {
    const screen = mountNativeScreen(await screens(), 'Saved', {
      appURL: origin,
      apiBase: origin,
      snapshots: { 'tipami-language': 'de' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyerfixture'
      },
      api() {
        return { data: [
          { slug: 'euro-kitchen', name: 'Euro Kitchen', cuisine: 'Bergisch', currency: 'eur', priceTier: 3, ratingAverage: 4.7, ratingCount: 12 },
          { slug: 'dollar-kitchen', name: 'Dollar Kitchen', cuisine: 'Pizza', currency: 'usd', priceTier: 1, ratingAverage: 4.2, ratingCount: 6 },
        ] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('★ 4,7'), 'saved ratings use German numbers')
      expect(screen.texts()).toContain('★ 4,2')
      expect(screen.texts()).toContain('Bergisch · €€€')
      expect(screen.texts()).toContain('Pizza · $')
      screen.keepSnapshot('tipami-language', 'en')
      await screen.waitFor(() => screen.texts().includes('★ 4.7'), 'saved ratings switch to English numbers')
      expect(screen.texts()).toContain('Bergisch · €€€')
      expect(screen.texts()).toContain('Pizza · $')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover exposes the orderable filter when opened from Orders and lets the buyer clear it', async () => {
    const requestedFilters: Array<string | null> = []
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      params: { partners: '1' },
      globals: { __stxNativeFocused: false },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyerfixture'
      },
      api(path) {
        const url = new URL(path, origin)
        if (url.pathname !== '/api/businesses')
          return { data: [] }
        const filter = url.searchParams.get('partners_only')
        requestedFilters.push(filter)
        return { data: [], total: filter ? 15 : 282, nextOffset: null }
      },
    })
    const orderOnline = () => visibleButton(screen, 'Order online')!
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-discover-scroll')), 'Discover mounts')
      screen.appear()
      await screen.waitFor(() => requestedFilters.length > 0, 'Discover requests the directory')
      expect(requestedFilters).toEqual(['1'])
      expect(orderOnline().props.accessibilityState).toMatchObject({ selected: true })
      expect(screen.ofType('Pressable').indexOf(orderOnline())).toBeLessThan(screen.ofType('Pressable').indexOf(visibleButton(screen, 'Delivery')!))
      screen.press(orderOnline())
      await screen.waitFor(() => requestedFilters.length > 1, 'deselecting the filter requests the directory again')
      expect(orderOnline().props.accessibilityState).toMatchObject({ selected: false })
      expect(requestedFilters).toEqual(['1', null])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Home keeps the current buyer’s tracking shortcut through a temporary order-list failure', async () => {
    const name = 'Active Fixture Kitchen'
    let orderReads = 0
    const screen = mountNativeScreen(await screens(), 'Home', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'buyer-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      api(path) {
        if (path === '/api/orders/track/fixture-track')
          return { data: { status: 'PROCESSING', changes: { items: orderReads === 1, address: false }, delivery: { editable: true } } }
        if (path !== '/api/orders/mine')
          return { data: [] }
        switch (++orderReads) {
          case 1:
          case 4: return { data: [{ businessName: name, status: 'PROCESSING', trackingToken: 'fixture-track' }] }
          case 2: return status(503, {})
          case 5: return status(401, {})
          default: return { data: [] }
        }
      },
    })
    const refresh = async (expected: number) => {
      screen.press(screen.byTestID('native-home-scroll')!, 'onRefresh')
      await screen.waitFor(() => orderReads === expected && screen.byTestID('native-home-scroll')?.props.refreshing === false,
        `the order refresh ${expected} completes`)
    }
    try {
      await screen.waitFor(() => screen.texts().includes(name), 'the active order is visible')
      await screen.waitFor(() => Boolean(screen.byTestID('native-home-active-add-items')), 'items can be added')
      expect(screen.byTestID('native-home-active-edit-address')).toBeUndefined()
      screen.press(screen.byTestID('native-home-active-add-items')!)
      await screen.waitFor(() => screen.opened.includes('/track?code=fixture-track&edit=items'), 'edit the current order')
      await refresh(2)
      expect(screen.texts()).toContain(name)
      screen.press(screen.byTestID('native-home-active-order')!)
      await screen.waitFor(() => screen.opened.includes('/track?code=fixture-track'), 'the buyer can still open tracking')

      await refresh(3)
      expect(screen.texts()).not.toContain(name)
      await refresh(4)
      expect(screen.texts()).toContain(name)
      expect(screen.byTestID('native-home-active-add-items')).toBeUndefined()
      expect(screen.byTestID('native-home-active-instructions')).toBeDefined()
      await refresh(5)
      expect(screen.texts()).not.toContain(name)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover honors a named region after using Near me or waiting for location', async () => {
    const location = { latitude: 50.95, longitude: 6.96 }
    const detected = { data: { ...location, name: 'Nearby fixture', currency: 'eur' } }
    const delayed = Promise.withResolvers<typeof detected>()
    const directory: URLSearchParams[] = []
    let detectionReads = 0
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      capabilities: ['geolocation'],
      native(module, method) {
        if (module === 'Location' && method === 'getCurrentPosition')
          return location
      },
      api(path) {
        const url = new URL(path, origin)
        if (url.pathname === '/api/locations/detect')
          return ++detectionReads === 1 ? detected : delayed.promise
        if (url.pathname === '/api/businesses')
          directory.push(url.searchParams)
        return { data: [], total: 0, nextOffset: null }
      },
    })
    const nearMe = () => screen.byTestID('native-discover-near-me')!
    try {
      await screen.waitFor(() => Boolean(nearMe()), 'nearby location is selectable')
      screen.press(nearMe())
      await screen.waitFor(() => directory.at(-1)?.get('lat') === '50.95', 'the nearby catalog uses detected coordinates')
      expect(nearMe().props.accessibilityState).toMatchObject({ selected: true })

      screen.newParams({ region: 'wuppertal', q: 'pizza' })
      await screen.waitFor(() => directory.at(-1)?.get('q') === 'pizza', 'the retained Discover tab handles the search link')
      expect(directory.at(-1)?.get('lat')).toBe('51.2562')
      expect(nearMe().props.accessibilityState).toMatchObject({ selected: false })
      expect(screen.byTestID('native-discover-region-wuppertal')?.props.accessibilityState).toMatchObject({ selected: true })

      screen.press(nearMe())
      await screen.waitFor(() => detectionReads === 2, 'the second location lookup is pending')
      screen.press(screen.byTestID('native-discover-region-los-angeles')!)
      await screen.waitFor(() => directory.at(-1)?.get('lat') === '34.0195', 'the explicit city selection loads Los Angeles')
      const requests = directory.length
      delayed.resolve(detected)
      await screen.settle()
      expect(directory).toHaveLength(requests)
      expect(screen.byTestID('native-discover-region-los-angeles')?.props.accessibilityState).toMatchObject({ selected: true })
    }
    finally {
      delayed.resolve(detected)
      screen.unmount()
    }
  }, 30_000)

  test('Discover resumes the latest typed search after returning to the tab', async () => {
    const directory: URLSearchParams[] = []
    // The typed search waits 250 ms before it loads. That wait is held here and
    // let run on demand, so "it never loads" is checked by running it, not by sleeping past it.
    const typedSearch = manualTimers(delay => delay === 250)
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      globals: typedSearch.globals,
      api(path) {
        const url = new URL(path, origin)
        if (url.pathname === '/api/businesses')
          directory.push(url.searchParams)
        return { data: [], total: 0, nextOffset: null }
      },
    })
    const input = () => screen.byTestID('native-discover-search')!
    try {
      await screen.waitFor(() => directory.length === 1 && Boolean(input()), 'the first Discover page loads')
      screen.type(input(), 'piz')
      screen.type(input(), 'pizza')
      expect(typedSearch.pending()).toBe(1)
      screen.disappear()
      typedSearch.elapse()
      await screen.settle()
      expect(directory.map(query => query.get('q'))).toEqual([null])

      screen.appear()
      await screen.waitFor(() => directory.at(-1)?.get('q') === 'pizza', 'the latest query loads on return')
      expect(directory.map(query => query.get('q'))).toEqual([null, 'pizza'])

      screen.type(input(), 'pasta')
      screen.press(screen.byTestID('native-discover-pickup')!)
      await screen.waitFor(() => directory.at(-1)?.get('fulfilment') === 'pickup', 'a filter loads the current search immediately')
      typedSearch.elapse()
      await screen.settle()
      expect(directory.map(query => query.get('q'))).toEqual([null, 'pizza', 'pasta'])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover keeps photo-free cards readable and resets category without changing the region', async () => {
    const directoryRequests: URLSearchParams[] = []
    const places = [
      { id: 1, name: 'Photo Kitchen', slug: 'photo-kitchen', type: 'restaurant', photo: '/images/fixture.jpg' },
      { id: 2, name: 'Corner Kitchen', slug: 'corner-kitchen', type: 'restaurant' },
    ]
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      api(path) {
        const url = new URL(path, origin)
        if (url.pathname !== '/api/businesses')
          return { data: [] }
        directoryRequests.push(url.searchParams)
        return { data: places, total: 2, nextOffset: null }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Corner Kitchen'), 'both listings appear without a guest session')
      const photos = screen.ofType('Image').filter(image => image.style.display !== 'none')
      expect(photos).toHaveLength(1)
      expect(photos[0].props.source?.uri).toBe(origin + '/images/fixture.jpg')
      expect(photos[0].props.objectFit).toBe('cover')
      expect(screen.texts()).toContain('Photo Kitchen')

      const all = () => screen.byTestID('native-discover-category-all')!
      const restaurant = () => screen.byTestID('native-discover-category-restaurant')!
      const wuppertal = () => screen.byTestID('native-discover-region-wuppertal')!
      screen.press(wuppertal())
      screen.press(restaurant())
      await screen.waitFor(() => directoryRequests.at(-1)?.get('type') === 'restaurant', 'Discover requests restaurant listings')
      expect(wuppertal().props.accessibilityState).toMatchObject({ selected: true })
      expect(restaurant().props.accessibilityState).toMatchObject({ selected: true })
      expect(all().props.accessibilityState).toMatchObject({ selected: false })

      await screen.waitFor(() => {
        const reset = screen.byTestID('native-discover-reset-filters')
        return Boolean(reset && reset.style.display !== 'none')
      }, 'Discover shows the reset control')
      screen.press(screen.byTestID('native-discover-reset-filters')!)
      await screen.waitFor(() => directoryRequests.at(-1)?.get('type') === null, 'Discover requests all listing types again')
      expect(directoryRequests.at(-1)?.get('lat')).toBe('51.2562')
      expect(all().props.accessibilityState).toMatchObject({ selected: true })
      expect(restaurant().props.accessibilityState).toMatchObject({ selected: false })
      expect(wuppertal().props.accessibilityState).toMatchObject({ selected: true })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover refreshes a saved place after leaving and returning to the tab', async () => {
    const place = { id: 1, name: 'Fixture Kitchen', slug: 'fixture-kitchen', type: 'restaurant' }
    let saved = true
    let catalogRequests = 0
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'buyer-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path) {
        if (path === '/api/saved')
          return { data: saved ? [place] : [] }
        if (path.startsWith('/api/businesses?')) {
          catalogRequests++
          return { data: [place], total: 1, nextOffset: null }
        }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Saved')), 'Discover shows the saved place')
      screen.disappear()
      saved = false
      screen.appear()
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Save')), 'Discover shows the place was removed from Saved')
      expect(visibleButton(screen, 'Saved')).toBeUndefined()
      expect(catalogRequests).toBe(1)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover keeps a save in progress when the buyer returns to the tab', async () => {
    const place = { id: 1, name: 'Fixture Kitchen', slug: 'fixture-kitchen', type: 'restaurant' }
    const saving = Promise.withResolvers<void>()
    let saved = false
    let savedReads = 0
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'buyer-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      async api(path) {
        if (path === '/api/saved') {
          savedReads++
          return { data: saved ? [place] : [] }
        }
        if (path === `/api/businesses/${place.slug}/save`) {
          await saving.promise
          saved = true
          return { data: { saved } }
        }
        return { data: [place], total: 1, nextOffset: null }
      },
    })
    try {
      const saveButton = (label: string) => visibleButton(screen, label)
      await screen.waitFor(() => saveButton('Save')?.props.disabled === false, 'the buyer can save the place')
      screen.press(saveButton('Save')!)
      await screen.waitFor(() => Boolean(saveButton('Saved')), 'the buyer sees the pending save')
      screen.disappear()
      screen.appear()
      await screen.settle()
      expect(saveButton('Saved')?.props.disabled).toBe(true)
      expect(savedReads).toBe(1)
      saving.resolve()
      await screen.waitFor(() => saveButton('Saved')?.props.disabled === false, 'the confirmed save is usable after the refresh')
      expect(savedReads).toBe(2)
    }
    finally {
      screen.unmount()
      saving.resolve()
    }
  }, 30_000)

  test('Discover keeps a rendered favorite action bound to the shopper who loaded it', async () => {
    const place = { id: 1, name: 'Fixture Kitchen', slug: 'fixture-kitchen', type: 'restaurant' }
    const favorites = Promise.withResolvers<{ data: typeof place[] }>()
    const writes: string[] = []
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path === '/api/saved')
          return request.headers?.Authorization === 'Bearer first-fixture' ? { data: [place] } : favorites.promise
        if (path.endsWith('/save')) {
          writes.push(request.headers?.Authorization ?? '')
          return { data: {} }
        }
        return { data: [place], total: 1, nextOffset: null }
      },
    })
    const button = (label: string) => visibleButton(screen, label)
    try {
      await screen.waitFor(() => Boolean(button('Saved')), 'first buyer sees their saved restaurant')
      screen.setSessionToken('second-fixture')
      screen.press(button('Saved')!)
      await screen.settle()
      expect(writes).toEqual([])

      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => button('Save')?.props.disabled === true, 'favorite waits for the incoming buyer')
      favorites.resolve({ data: [] })
      await screen.waitFor(() => Boolean(button('Save')) && !button('Save')?.props.disabled, 'second buyer can use their own favorite state')
      screen.press(button('Save')!)
      await screen.waitFor(() => writes.length === 1, 'second buyer can save normally')
      expect(writes).toEqual(['Bearer second-fixture'])
    }
    finally {
      screen.unmount()
      favorites.resolve({ data: [] })
    }
  }, 30_000)

  test('order history offers a localized retry after an outage and restores the receipt', async () => {
    let reads = 0
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      snapshots: { 'tipami-language': 'de' },
      secureStorage: { 'tipami.visitor': 'nativebuyerfixture' },
      api(path) {
        if (path !== '/api/orders/mine')
          return { data: [] }
        if (++reads === 1)
          return status(503)
        return { data: [{ id: 72, businessName: 'Fixture Kitchen', status: 'PENDING', orderType: 'PICKUP', totalCents: 1399, currency: 'eur', trackingToken: 'receipt-fixture' }] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Deine Bestellungen konnten nicht geladen werden.'), 'history failed')
      const retry = screen.byTestID('native-orders-retry')
      expect(retry).toBeDefined()
      expectReadableAction(screen.all(), retry!, 'Erneut versuchen')
      screen.press(retry!)
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), 'same screen recovered')
      expect(screen.byTestID('native-orders-retry')).toBeUndefined()
      expect(reads).toBe(2)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('order history clears at a buyer change and ignores a delayed refresh', async () => {
    const oldOrder = { id: 1, businessName: 'First fixture kitchen', status: 'PENDING', orderType: 'PICKUP', totalCents: 1999, currency: 'usd', trackingToken: 'first-tracking-fixture' }
    const newOrder = { ...oldOrder, id: 2, businessName: 'Second fixture kitchen', trackingToken: 'second-tracking-fixture' }
    const reservation = { id: 8, title: 'Evening Bread Bag', businessName: 'First fixture kitchen', totalCents: 400,
      currency: 'usd', quantity: 1, pickupCode: 'RES-ABC123', pickupStart: '17:30', pickupEnd: '19:00' }
    const previousRefresh = Promise.withResolvers<{ data: typeof oldOrder[], surplusReservations?: typeof reservation[] }>()
    const currentHistory = Promise.withResolvers<{ data: typeof newOrder[] }>()
    let oldRequests = 0
    let newRequests = 0
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path === '/api/reservations/mine')
          return { data: request.headers?.Authorization === 'Bearer first-fixture'
            ? [{ id: 5, businessName: 'First table', confirmationCode: 'PRIVATE-TABLE', reservedDate: '2099-01-01', partySize: 2, timeSlot: '18:00', timeLabel: '18:00' }]
            : [] }
        expect(path).toBe('/api/orders/mine')
        if (request.headers?.Authorization === 'Bearer first-fixture')
          return ++oldRequests === 1 ? { data: [oldOrder], surplusReservations: [reservation] } : previousRefresh.promise
        expect(request.headers?.Authorization).toBe('Bearer second-fixture')
        newRequests++
        return currentHistory.promise
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(oldOrder.businessName), 'first buyer sees their order')
      await screen.waitFor(() => screen.texts().includes('PRIVATE-TABLE'), 'first buyer sees their table')
      expect(screen.texts()).toContain('Pickup code RES-ABC123')
      screen.press(screen.byTestID('native-orders-scroll')!, 'onRefresh')
      await screen.waitFor(() => oldRequests === 2, 'first buyer refresh is pending')

      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => newRequests === 1, 'second buyer history starts loading')
      expect(screen.texts()).not.toContain(oldOrder.businessName)
      expect(screen.texts()).not.toContain('Pickup code RES-ABC123')
      expect(screen.texts()).not.toContain('PRIVATE-TABLE')

      currentHistory.resolve({ data: [newOrder] })
      await screen.waitFor(() => screen.texts().includes(newOrder.businessName), 'second buyer sees their order')
      previousRefresh.resolve({ data: [oldOrder], surplusReservations: [reservation] })
      await screen.settle()
      expect(screen.texts()).toContain(newOrder.businessName)
      expect(screen.texts()).not.toContain(oldOrder.businessName)
      expect(screen.texts()).not.toContain('Pickup code RES-ABC123')
      expect(screen.texts()).not.toContain('PRIVATE-TABLE')

      const track = screen.ofType('Pressable').find(node => node.style.display !== 'none' && node.children.some(
        child => typeof child !== 'string' && child.type === 'Text' && child.children.includes('Track order'),
      ))
      expect(track).toBeDefined()
      screen.press(track!)
      await screen.waitFor(() => screen.opened.length === 1, 'the current buyer can open tracking')
      expect(screen.opened[0]).toBe('/track?code=second-tracking-fixture')

      screen.setSessionToken('third-fixture')
      screen.press(track!)
      await screen.settle()
      expect(screen.opened).toHaveLength(1)
    }
    finally {
      screen.unmount()
      previousRefresh.resolve({ data: [] })
      currentHistory.resolve({ data: [] })
    }
  }, 30_000)

  test.each([false, true])('native buyers can toggle a stamp discount and place the reviewed wallet-only order (first payment check interrupted: %s)', async (interrupted) => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativewalletfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('wallet-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 600,
    }])
    const quotes: { reward: boolean, credit: number }[] = []
    const placed: Record<string, unknown>[] = []
    let placedReceipt: Record<string, unknown> | undefined
    let paymentChecks = 0
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return '11111111-2222-4333-8444-555555555555'
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', offersPickup: true } } }
        if (path === '/api/addresses')
          return { data: [] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path === '/api/checkout/attempts/11111111-2222-4333-8444-555555555555') {
          paymentChecks++
          if (interrupted && paymentChecks === 1)
            return { error: 'unavailable' }
          return { data: { state: 'succeeded', receipt: placedReceipt, failure: null } }
        }

        const body = JSON.parse(String(request.body))
        const credit = body.walletCreditCents ?? 0
        const reward = body.useLoyaltyReward === true
        const totalCents = reward ? 500 : 600
        const pricing = {
          subtotalCents: 600, totalCents, undiscountedTotalCents: 600,
          loyaltyRewardAvailableCents: 100,
          ...(reward ? { loyaltyRewardAppliedCents: 100, discountCents: 100 } : {}),
          walletCreditAvailableCents: 2500, walletCreditUsableCents: totalCents,
          ...(credit ? { walletCreditAppliedCents: credit, cashDueCents: totalCents - credit } : {}),
        }
        if (path === '/api/orders/quote') {
          quotes.push({ reward, credit })
          return { data: pricing }
        }
        expect(path).toBe('/api/orders')
        placed.push(body)
        placedReceipt = { orderId: 7, trackingToken: 'wallet-order', fulfilment: 'pickup', currency: 'usd', pricing }
        return { data: placedReceipt }
      },
    })
    const enabled = (label: string) => {
      const button = visibleButton(screen, label)
      return button && !button.props.disabled ? button : undefined
    }
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && Boolean(visibleButton(screen, 'Review total')), 'native basket loads')
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Apply $6.00')), 'review shows the available credit')
      expect(screen.texts()).toContain('$25.00 available')
      screen.press(screen.byTestID('native-checkout-loyalty')!)
      await screen.waitFor(() => Boolean(enabled('Remove reward')), 'the review includes the selected stamp discount')
      expect(screen.texts()).toContain('$1.00 stamp reward applied')
      screen.press(visibleButton(screen, 'Remove reward')!)
      await screen.waitFor(() => Boolean(enabled('Apply reward')), 'removing the stamp discount restores the original quote')
      screen.press(screen.byTestID('native-checkout-credit')!)
      await screen.waitFor(() => Boolean(enabled('Remove credit')), 'quote reflects full credit')
      expect(screen.byTestID('native-checkout-credit-summary')?.style.display).not.toBe('none')
      expect(screen.texts()).toContain('Amount due · $0.00')
      expect(screen.texts()).toContain('Your Tipami credit covers this order.')
      expect(screen.texts()).not.toContain('You pay on the next screen, by card or wallet.')
      screen.press(visibleButton(screen, 'Remove credit')!)
      await screen.waitFor(() => Boolean(enabled('Apply $6.00')), 'credit can be removed')
      expect(screen.byTestID('native-checkout-credit-summary')?.style.display).toBe('none')
      expect(screen.texts()).toContain('You pay on the next screen, by card or wallet.')
      screen.press(visibleButton(screen, 'Apply reward')!)
      await screen.waitFor(() => Boolean(enabled('Apply $5.00')), 'wallet credit uses the discounted order total')
      screen.press(visibleButton(screen, 'Apply $5.00')!)
      await screen.waitFor(() => Boolean(enabled('Remove credit')), 'the quote keeps both the reward and wallet credit')

      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-place-confirm')), 'the order waits for a last look')
      screen.press(screen.byTestID('native-place-confirm')!)
      if (interrupted) {
        await screen.waitFor(() => paymentChecks === 1 && Boolean(enabled('Check payment')), 'a placed order can retry payment verification')
        expect(screen.texts()).toContain('Payment could not be verified. Try again.')
        expect(screen.texts()).not.toContain('That order could not be placed.')
        const notice = screen.byTestID('native-checkout-error')!
        expect(notice.props.accessibilityLiveRegion).toBe('polite')
        expect(notice.children).toContain('Payment could not be verified. Try again.')
        screen.press(screen.byTestID('native-check-payment')!)
      }
      await screen.waitFor(() => paymentChecks === (interrupted ? 2 : 1) && Boolean(enabled('Track order')), 'the wallet-only receipt is ready to track')
      expect(screen.byTestID('native-checkout-error')?.style.display).toBe('none')
      expect(screen.texts()).toContain('Card amount · $0.00')
      expect(screen.texts()).toContain('$1.00 stamp reward applied')
      expect(visibleButton(screen, 'Pay securely')).toBeUndefined()
      expect(quotes).toEqual([
        { reward: false, credit: 0 },
        { reward: true, credit: 0 },
        { reward: false, credit: 0 },
        { reward: false, credit: 600 },
        { reward: false, credit: 0 },
        { reward: true, credit: 0 },
        { reward: true, credit: 500 },
      ])
      expect(placed).toMatchObject([{ expectedTotalCents: 500, walletCreditCents: 500, useLoyaltyReward: true }])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a placed checkout reads its attempt again after an interruption', async () => {
    const requests: string[] = []
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: {
        'tipami.visitor': 'nativepaymentfixture',
        [`tipami.session:${origin}`]: 'token:receipt-buyer',
        [`tipami.checkout:${origin}:session:receipt-buyer:a-shop`]: JSON.stringify({
          basket: [], placement: null, attempt: { placementKey: receiptAttemptKey, orderId: 7, trackingToken: 'same-paid-order' },
        }),
      },
      api(path) {
        requests.push(path)
        return requests.length === 1 ? { error: 'unavailable' } : { data: { state: 'succeeded', receipt: savedReceipt, failure: null } }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-checkout-retry')) && screen.byTestID('native-checkout-retry')!.style.display !== 'none', 'an unreadable attempt can be read again')
      screen.press(screen.byTestID('native-checkout-retry')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Track order')), 'the settled attempt can be tracked')
      expect(screen.texts()).toContain('$6.00')
      expect(requests).toEqual([`/api/checkout/attempts/${receiptAttemptKey}`, `/api/checkout/attempts/${receiptAttemptKey}`])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('checkout checks the same receipt after delayed payment without opening another sheet', async () => {
    const visitor = 'nativepaymentfixture'
    const timers = new Map<number, () => void>()
    const paymentPath = '/payment/native#grantfixture.' + 'a'.repeat(43)
    const receiptKey = `tipami.checkout:${origin}:session:receipt-buyer:a-shop`
    const uuid = '60be8a2e-d2bf-4b2a-a409-2bb088c81116'
    const ref = uuid.replaceAll('-', '')
    let browserOpens = 0
    let checks = 0
    let paid = false
    let holdCheck = false
    const settlement = Promise.withResolvers<{ data: { state: 'succeeded', receipt: typeof savedReceipt, failure: null } }>()
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      capabilities: ['browser', 'crypto'],
      secureStorage: {
        'tipami.visitor': visitor,
        [`tipami.session:${origin}`]: 'token:receipt-buyer',
        [receiptKey]: JSON.stringify({
          basket: [], placement: null, attempt: { placementKey: receiptAttemptKey, orderId: 7, trackingToken: 'same-paid-order' },
        }),
      },
      globals: {
        setTimeout(callback: () => void, delay: number) {
          if (delay === 2_000 || delay === 5_000 || delay === 10_000) {
            timers.set(-delay, () => { timers.delete(-delay); callback() })
            return -delay
          }
          return setTimeout(callback, delay)
        },
        clearTimeout(timer: ReturnType<typeof setTimeout> | number) {
          if (typeof timer === 'number' && timer < 0)
            timers.delete(timer)
          else
            clearTimeout(timer)
        },
      },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return uuid
        if (module === 'Browser' && method === 'open') {
          expect(args[0]).toBe(`${origin}/payment/native?return=${ref}#${paymentPath.split('#')[1]}`)
          browserOpens++
          return { cancelled: false }
        }
      },
      api(path, request) {
        if (path === '/api/payment/7/native') {
          expect(request.method).toBe('POST')
          return { data: { state: 'payment', path: paymentPath } }
        }
        expect([path, request.method ?? 'GET']).toEqual([`/api/checkout/attempts/${receiptAttemptKey}`, 'GET'])
        checks++
        if (holdCheck)
          return settlement.promise
        return { data: { state: paid ? 'succeeded' : 'payment_intent_created', receipt: savedReceipt, failure: null } }
      },
    })
    try {
      const check = () => visibleButton(screen, 'Check payment')
      await screen.waitFor(() => Boolean(check()) && check()!.props.disabled === false, 'a pending receipt offers a status check')
      expect(visibleButton(screen, 'Track order')).toBeUndefined()
      screen.press(check()!)
      await screen.waitFor(() => checks === 2 && check()?.props.disabled === false, 'the manual check reads the original receipt')
      expect(browserOpens).toBe(0)
      expect(timers.size).toBe(0)

      screen.press(screen.byTestID('native-pay-order')!)
      await screen.waitFor(() => browserOpens === 1 && timers.has(-2_000), 'the returned payment sheet schedules settlement checks')
      const bundle = await screens()
      const returned = mountNativeScreen(bundle, 'PaymentReturn', {
        appURL: origin,
        apiBase: origin,
        params: { ref },
        secureStorage: { ...screen.secureStorage },
      })
      const otherBuyer = mountNativeScreen(bundle, 'PaymentReturn', {
        appURL: origin,
        apiBase: origin,
        params: { ref },
        secureStorage: { ...screen.secureStorage, [sessionKey]: 'token:another-buyer' },
      })
      try {
        await returned.waitFor(() => returned.replaced.length === 1, 'a new native process opens the original receipt')
        expect(returned.replaced).toEqual(['/checkout/a-shop?receipt=7'])
        await otherBuyer.waitFor(() => otherBuyer.texts().some(text => text.includes('payment link is no longer available')), 'a different buyer cannot claim the return')
        expect(otherBuyer.replaced).toEqual([])
      }
      finally {
        returned.unmount()
        otherBuyer.unmount()
      }
      expect(screen.texts()).toContain('Payment due')
      timers.get(-2_000)!()
      await screen.waitFor(() => timers.has(-5_000), 'a delayed provider confirmation receives a second check')
      screen.background()
      await screen.waitFor(() => timers.size === 0, 'background checkout cancels the check')
      screen.resume()
      await screen.waitFor(() => timers.has(-5_000), 'foregrounding resumes the remaining checks')
      timers.get(-5_000)!()
      await screen.waitFor(() => timers.has(-10_000), 'the receipt is still waiting on the provider')

      holdCheck = true
      const beforeLastCheck = checks
      timers.get(-10_000)!()
      await screen.waitFor(() => checks === beforeLastCheck + 1, 'the last automatic check is in flight')
      screen.background()
      settlement.resolve({ data: { state: 'succeeded', receipt: savedReceipt, failure: null } })
      await screen.settle()
      expect(visibleButton(screen, 'Track order')).toBeUndefined()
      holdCheck = false
      paid = true
      screen.resume()
      await screen.waitFor(() => timers.has(-10_000), 'an interrupted last check can resume in the foreground')
      timers.get(-10_000)!()
      await screen.waitFor(() => !screen.texts().includes('Payment due') && Boolean(visibleButton(screen, 'Track order')), 'verified settlement replaces Pay with Track order')
      expect(browserOpens).toBe(1)
      expect(timers.size).toBe(0)
      expect(screen.texts()).not.toContain('Payment due')
      expect(screen.byTestID('native-pay-order')).toBeUndefined()
      screen.press(visibleButton(screen, 'Track order')!)
      await screen.waitFor(() => screen.opened.includes('/track?code=same-paid-order&checkout=1'), 'Track order opens the original receipt')
      await screen.settle()
      const attemptOf = (stored: Record<string, string>) => JSON.parse(stored[receiptKey] ?? '{}').attempt
      expect(attemptOf(screen.secureStorage)).toMatchObject({ orderId: 7 })

      let trackingAvailable = false
      const tracking = mountNativeScreen(await screens(), 'Track', {
        appURL: origin,
        apiBase: origin,
        params: { code: 'same-paid-order', checkout: '1' },
        capabilities: ['secureStorage'],
        secureStorage: screen.secureStorage,
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get')
            return tracking.secureStorage[String(args[0])] ?? null
        },
        api: () => trackingAvailable
          ? { data: { status: 'PENDING', orderType: 'PICKUP', business: { slug: 'a-shop' } } }
          : status(502, {}),
      })
      try {
        await tracking.waitFor(() => Boolean(tracking.byTestID('native-track-retry')), 'the failed tracking request leaves a retry action')
        expect(attemptOf(tracking.secureStorage)).toMatchObject({ orderId: 7 })
        trackingAvailable = true
        expectReadableAction(tracking.all(), tracking.byTestID('native-track-retry')!, 'Try again')
        tracking.press(tracking.byTestID('native-track-retry')!)
        // Loading the order's tracking lets its checkout attempt go.
        await tracking.waitFor(() => attemptOf(tracking.secureStorage) === null, 'loading the matching order retires its checkout receipt')
        expect(tracking.secureStorage[`${receiptKey}:tracked`]).toBeUndefined()
      }
      finally {
        tracking.unmount()
      }
    }
    finally {
      settlement.resolve({ data: { state: 'succeeded', receipt: savedReceipt, failure: null } })
      screen.unmount()
    }
  }, 30_000)

  test.each([1, 12])('native checkout waits for confirmation and closes review on losing focus (dish count %i)', async (count) => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativecountdownfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('countdown-fixture-token')
    const dishes = Array.from({ length: count }, (_, index) => ({
      productId: index + 1, quantity: 2, modifierIds: [], notes: '', key: 'dish-' + index,
      name: 'Fixture taco ' + (index + 1), labels: [], unitCents: 450,
    }))
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket(dishes)
    const placed: Record<string, unknown>[] = []
    let quotes = 0
    // Anything the screen means to do a second or more from now is held here,
    // so the buyer can read the review for ten minutes without waiting ten minutes.
    const later = manualTimers(delay => delay >= 1_000)
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      capabilities: ['crypto'],
      globals: later.globals,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return '11111111-2222-4333-8444-555555555556'
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', offersPickup: true } } }
        if (path === '/api/addresses')
          return { data: [] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        const pricing = { subtotalCents: 900 * count, totalCents: 900 * count }
        const receipt = { orderId: 8, trackingToken: 'countdown-order', fulfilment: 'pickup', currency: 'usd', pricing }
        if (path.startsWith('/api/checkout/attempts/'))
          return { data: { state: 'succeeded', receipt, failure: null } }
        if (path === '/api/orders/quote') {
          quotes++
          return { data: pricing }
        }
        placed.push(JSON.parse(String(request.body)))
        return { data: receipt }
      },
    })
    const shown = (id: string) => screen.byTestID(id)?.style.display !== 'none'
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && Boolean(visibleButton(screen, 'Review total')), 'native basket loads')
      await screen.settle()
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotes === 1, 'the total is quoted')
      await screen.settle()
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review') && Boolean(visibleButton(screen, 'Confirm order')), 'the last look opens')
      const scrollTarget = () => screen.byTestID('native-checkout-scroll')?.props.scrollTarget
      expect(scrollTarget()).toEqual({ id: 'native-place-review', key: 1, animated: false })
      const reviewNotice = () => screen.byTestID('native-place-notice')!
      expect(screen.byTestID('native-place-review')!.props.accessibilityLiveRegion).toBeUndefined()
      expect(reviewNotice().props.accessibilityLiveRegion).toBe('polite')
      expect(reviewNotice().children).toContain('Nothing is sent until you confirm.')
      for (const dish of dishes)
        expect(screen.texts()).toContain('2× ' + dish.name)
      screen.press(screen.byTestID('native-checkout-store-tip')!)
      await screen.settle()
      expect(quotes).toBe(1)
      // No time limit (WCAG 2.2.1): reading the review for longer sends nothing.
      later.elapse()
      await screen.settle()
      expect(placed).toEqual([])
      expect(shown('native-place-review')).toBe(true)
      screen.press(screen.byTestID('native-place-back')!)
      await screen.waitFor(() => !shown('native-place-review') && Boolean(visibleButton(screen, 'Place order')), 'going back returns to the review')
      expect(scrollTarget()).toBeNull()
      later.elapse()
      await screen.settle()
      expect(placed).toEqual([])
      await screen.settle()
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review'), 'a new last look starts')
      expect(scrollTarget()).toEqual({ id: 'native-place-review', key: 2, animated: false })
      screen.appState('inactive')
      screen.background()
      await screen.waitFor(() => !shown('native-place-review'), 'backgrounding checkout cancels the last look')
      expect(scrollTarget()).toBeNull()
      expect(placed).toEqual([])
      screen.resume()
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Place order')), 'foregrounding checkout returns to review')
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review'), 'the buyer restarts the last look')
      expect(scrollTarget()).toEqual({ id: 'native-place-review', key: 3, animated: false })
      screen.disappear()
      await screen.waitFor(() => !shown('native-place-review'), 'leaving checkout cancels the last look')
      screen.appear()
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Place order')), 'returning to checkout keeps the reviewed total')
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review'), 'the last look opens again')
      await screen.settle()
      expect(placed).toEqual([])
      screen.press(screen.byTestID('native-place-confirm')!)
      await screen.waitFor(() => placed.length === 1, 'confirming places the order')
      expect(placed[0]?.lines).toEqual(dishes.map(({ productId, quantity, modifierIds, notes }) => ({ productId, quantity, modifierIds, notes })))
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native delivery checkout sends drop-off, speed, a promo code and tips, and shows what they cost', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativeextrasfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('extras-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 2, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
    }])
    const address = { id: 4, label: 'Home', line: '1 Fixture St', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'los-angeles' }
    const quotes: any[] = []
    const placed: Record<string, unknown>[] = []
    let refusePromo = true
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return '11111111-2222-4333-8444-555555555557'
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', market: 'los-angeles', offersDelivery: true } } }
        if (path === '/api/addresses')
          return { data: [address] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path.startsWith('/api/checkout/attempts/'))
          return { data: { state: 'succeeded', receipt: { orderId: 8, trackingToken: 'tip-fixture-order', fulfilment: 'delivery', currency: 'usd', pricing: { totalCents: 3049 } }, failure: null } }
        if (path.endsWith('/promos'))
          return { data: [{ id: 3, code: 'SAVE10', type: 'percentage', value: 10, minimumCents: 1500, maxCents: null, endsOn: '2026-12-31' }] }
        const body = JSON.parse(String(request.body))
        if (path === '/api/orders') {
          placed.push(body)
          return { data: { orderId: 8, trackingToken: 'tip-fixture-order', fulfilment: 'delivery', currency: 'usd', pricing: { totalCents: 3049 } } }
        }
        expect(path).toBe('/api/orders/quote')
        quotes.push(body)
        if (body.promoCode && refusePromo)
          return status(422, { message: 'That code has been used up.', code: 'promo_invalid' })
        return { data: {
          dropoffPinRequired: true,
          subtotalCents: 2000, discountCents: body.promoCode ? 200 : 0, undiscountedTotalCents: 2500, deliveryFeeCents: 300,
          priorityFeeCents: body.deliverySpeed === 'priority' ? 299 : 0, tipCents: body.tipCents ?? 0, storeTipCents: body.storeTipCents ?? 0,
          totalCents: 2399 + (body.tipCents ?? 0) + (body.storeTipCents ?? 0),
        } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && Boolean(visibleButton(screen, 'Review total')), 'native basket loads')
      screen.press(visibleButton(screen, 'Home · 1 Fixture St')!)
      screen.press(screen.byTestID('native-checkout-dropoff-hand')!)
      screen.press(screen.byTestID('native-checkout-time-priority')!)
      screen.type(screen.byTestID('native-checkout-instructions')!, 'Gate 4')
      // A gift names who the courier asks for, and their number is the order's contact phone.
      screen.press(screen.byTestID('native-checkout-gift')!)
      await screen.settle()
      screen.type(screen.byTestID('native-checkout-gift-recipient')!, 'Sam')
      screen.type(screen.byTestID('native-checkout-gift-phone')!, '+1 310 555 0199')
      await screen.settle()
      expect(screen.byTestID('native-checkout-phone')?.props.value).toBe('+1 310 555 0199')
      // The restaurant lists this code at checkout, so it applies with a tap.
      expect(screen.texts()).toEqual(expect.arrayContaining(['Promotions', 'SAVE10', '10% off · from $15.00 · until 2026-12-31']))
      screen.press(screen.byTestID('native-checkout-promo-3')!)
      await screen.waitFor(() => screen.texts().includes('Applied to this order'), 'the listed code is applied')
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => screen.texts().includes('That code has been used up.'), 'a refused code says why')
      expect(screen.byTestID('native-checkout-promo-error')?.props.accessibilityLiveRegion).toBe('polite')
      expect(quotes[0]).toMatchObject({ fulfilment: 'delivery', deliveryAddressId: 4, dropoffOption: 'hand', deliverySpeed: 'priority', deliveryInstructions: 'Gate 4', promoCode: 'SAVE10', tipCents: 0, storeTipCents: 0 })

      refusePromo = false
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => screen.texts().includes('Promo · -$2.00'), 'the code comes off the review')
      expect(screen.byTestID('native-checkout-promo-error')?.style.display).toBe('none')
      expect(screen.texts()).toContain('You\'re saving $2.00 on this order')
      expect(screen.byTestID('native-checkout-saving')?.style.display).not.toBe('none')
      // What it would have cost is struck through beside the total.
      expect(screen.byTestID('native-checkout-was')?.children).toContain('$25.00')
      expect(screen.byTestID('native-checkout-was')?.style.display).not.toBe('none')
      expect(screen.byTestID('native-checkout-pay-row')).toBeTruthy()
      expect(screen.byTestID('native-checkout-pin')).toBeDefined()
      expect(screen.texts()).toContain('Meet your courier in person. You’ll find a 4-digit PIN in order tracking when your order is on the way.')
      // The order summary starts folded and opens to the lines.
      expect(screen.byTestID('native-checkout-summary-lines')?.style.display).toBe('none')
      expect(screen.texts()).toContain('2 items · Fixture Kitchen')
      screen.press(screen.byTestID('native-checkout-summary')!)
      await screen.waitFor(() => screen.byTestID('native-checkout-summary-lines')?.style.display !== 'none', 'the summary unfolds')
      expect(screen.texts()).toEqual(expect.arrayContaining(['2×', 'Fixture dish', '$20.00']))
      expect(screen.texts()).toEqual(expect.arrayContaining(['Priority · $2.99', '15% · $3.00']))
      expect(screen.byTestID('native-checkout-tip')?.style.display).not.toBe('none')

      screen.press(screen.byTestID('native-checkout-tip-15')!)
      await screen.waitFor(() => screen.texts().includes('Tip · $3.00'), 'a 15% tip on the food is quoted')
      screen.press(screen.byTestID('native-checkout-store-tip')!)
      await screen.waitFor(() => screen.texts().includes('Kitchen tip · $2.00'), 'the kitchen tip is quoted')
      expect(quotes.at(-1)).toMatchObject({ tipCents: 300, storeTipCents: 200, promoCode: 'SAVE10' })

      // A tip in money rather than a share: a bad amount says so, a good one is quoted.
      screen.press(screen.byTestID('native-checkout-tip-other')!)
      await screen.settle()
      expect(screen.byTestID('native-place-order')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-place-order')!)
      await screen.settle()
      expect(screen.byTestID('native-place-review')?.style.display).toBe('none')
      screen.type(screen.byTestID('native-checkout-tip-amount')!, 'lots')
      await screen.settle()
      screen.press(screen.byTestID('native-checkout-tip-save')!)
      await screen.waitFor(() => screen.texts().includes('Enter an amount, like 5 or 4.50.'), 'an unreadable tip is refused')
      expect(screen.byTestID('native-checkout-tip-error')?.props.accessibilityLiveRegion).toBe('polite')
      screen.type(screen.byTestID('native-checkout-tip-amount')!, '4.50')
      await screen.settle()
      screen.press(screen.byTestID('native-checkout-tip-save')!)
      await screen.waitFor(() => screen.texts().includes('Tip · $4.50'), 'the custom tip is quoted')
      expect(screen.byTestID('native-checkout-tip-error')?.style.display).toBe('none')
      expect(quotes.at(-1)).toMatchObject({ tipCents: 450 })
      expect(screen.texts()).toContain('$4.50 · Edit')
      expect(screen.byTestID('native-place-order')?.props.disabled).toBe(false)
      const quoteCount = quotes.length
      screen.press(screen.byTestID('native-checkout-tip-other')!)
      await screen.waitFor(() => screen.byTestID('native-place-order')?.props.disabled === true, 'editing a saved tip locks placement')
      screen.type(screen.byTestID('native-checkout-tip-amount')!, '9.00')
      screen.press(screen.byTestID('native-checkout-tip-cancel')!)
      await screen.waitFor(() => screen.byTestID('native-place-order')?.props.disabled === false, 'cancelling restores placement')
      expect(quotes).toHaveLength(quoteCount)
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => screen.byTestID('native-place-review')?.style.display !== 'none', 'the confirmed tip can enter the last look')
      screen.press(screen.byTestID('native-place-confirm')!)
      await screen.waitFor(() => placed.length === 1, 'placing sends one request')
      expect(placed[0]).toMatchObject({ tipCents: 450, expectedTotalCents: 3049, giftRecipient: 'Sam', contactPhone: '+1 310 555 0199' })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native delivery checkout places dropoff, entrance and parking pins on a map and sends them as the web does', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativepinsfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('pins-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
    }])
    const home = { id: 4, label: 'Home', line: '1 Fixture St', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'los-angeles', latitude: 34.05, longitude: -118.24 }
    const work = { ...home, id: 5, label: 'Work', line: '9 Office Ave', latitude: 34.06, longitude: -118.25 }
    const quotes: any[] = []
    const placed: Record<string, unknown>[] = []
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return '11111111-2222-4333-8444-555555555558'
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', market: 'los-angeles', offersDelivery: true } } }
        if (path === '/api/addresses')
          return { data: [home, work] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path.endsWith('/promos'))
          return { data: [] }
        if (path.startsWith('/api/checkout/attempts/'))
          return { data: { state: 'succeeded', receipt: { orderId: 9, trackingToken: 'tip-fixture-pins', fulfilment: 'delivery', currency: 'usd', pricing: { totalCents: 1300 } }, failure: null } }
        const body = JSON.parse(String(request.body))
        if (path === '/api/orders') {
          placed.push(body)
          return { data: { orderId: 9, trackingToken: 'tip-fixture-pins', fulfilment: 'delivery', currency: 'usd', pricing: { totalCents: 1300 } } }
        }
        expect(path).toBe('/api/orders/quote')
        quotes.push(body)
        return { data: { subtotalCents: 1000, deliveryFeeCents: 300, totalCents: 1300 } }
      },
    })
    const shown = (id: string) => {
      const node = screen.byTestID(id)
      return Boolean(node && node.style.display !== 'none')
    }
    const map = () => screen.byTestID('native-pins-map')!
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && Boolean(visibleButton(screen, 'Review total')), 'native basket loads')
      // The editor opens from the delivery address once an address with a position is chosen.
      expect(shown('native-checkout-pins')).toBe(false)
      expect(screen.byTestID('native-pins-map')).toBeUndefined()
      screen.press(visibleButton(screen, 'Home · 1 Fixture St')!)
      await screen.waitFor(() => shown('native-checkout-pins'), 'a chosen address offers the pin editor')
      screen.press(screen.byTestID('native-checkout-pins')!)
      await screen.waitFor(() => shown('native-pins-sheet'), 'the pin editor opens')
      expect(map().type).toBe('Map')
      expect(map().props.basemap).toBe('standard')
      expect(map().props.region).toEqual({ center: { latitude: 34.05, longitude: -118.24 }, span: { latitudeDelta: 0.003, longitudeDelta: 0.003 } })
      // All three pins start on the address, the one being edited in colour.
      expect(map().props.markers.map((marker: any) => [marker.id, marker.geometry])).toEqual([
        ['dropoff', [34.05, -118.24]], ['entrance', [34.05, -118.24]], ['parking', [34.05, -118.24]],
      ])
      expect(map().props.markers[0].pinColor).not.toBe(map().props.markers[1].pinColor)
      expect(screen.byTestID('native-quote-order')?.props.disabled).toBe(true)

      // A tap on the map moves the pin being edited.
      screen.press(map(), 'onPress', { latitude: 34.0501, longitude: -118.2401 })
      screen.press(screen.byTestID('native-pin-kind-entrance')!)
      await screen.settle()
      screen.press(map(), 'onPress', { latitude: 34.0502, longitude: -118.2402 })
      await screen.waitFor(() => map().props.markers[1].geometry[0] === 34.0502, 'the entrance pin moves')
      expect(map().props.markers[0].geometry).toEqual([34.0501, -118.2401])

      // Cancelling keeps what was saved before: nothing yet.
      screen.press(screen.byTestID('native-pins-cancel')!)
      await screen.waitFor(() => !shown('native-pins-sheet'), 'cancel closes the editor')
      expect(screen.byTestID('native-pins-map')).toBeUndefined()
      screen.press(screen.byTestID('native-checkout-pins')!)
      await screen.settle()
      expect(map().props.markers[0].geometry).toEqual([34.05, -118.24])

      screen.press(map(), 'onPress', { latitude: 34.0501, longitude: -118.2401 })
      screen.press(screen.byTestID('native-pin-kind-parking')!)
      await screen.settle()
      screen.press(map(), 'onPress', { latitude: 34.0499, longitude: -118.2398 })
      await screen.settle()
      screen.press(screen.byTestID('native-pins-save')!)
      await screen.waitFor(() => !shown('native-pins-sheet') && screen.texts().includes('Dropoff · Parking'), 'saved pins are summarised')

      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotes.length === 1 && Boolean(visibleButton(screen, 'Place order')), 'the total is reviewed')
      // Only what was placed, exactly as the web checkout sends it.
      expect(quotes[0].pins).toEqual({
        dropoff: { latitude: 34.0501, longitude: -118.2401 },
        parking: { latitude: 34.0499, longitude: -118.2398 },
      })
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review'), 'the last look opens')
      screen.press(screen.byTestID('native-place-confirm')!)
      await screen.waitFor(() => placed.length === 1, 'placing sends one request')
      expect(placed[0]).toMatchObject({ deliveryAddressId: 4, pins: quotes[0].pins })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native checkout drops pins placed on one address when another is chosen', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativepinsswitch' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('pins-switch-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
    }])
    const home = { id: 4, label: 'Home', line: '1 Fixture St', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'los-angeles', latitude: 34.05, longitude: -118.24 }
    const work = { ...home, id: 5, label: 'Work', line: '9 Office Ave', latitude: 34.06, longitude: -118.25 }
    const quotes: any[] = []
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', market: 'los-angeles', offersDelivery: true } } }
        if (path === '/api/addresses')
          return { data: [home, work] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path.endsWith('/promos'))
          return { data: [] }
        quotes.push(JSON.parse(String(request.body)))
        return { data: { subtotalCents: 1000, deliveryFeeCents: 300, totalCents: 1300 } }
      },
    })
    const map = () => screen.byTestID('native-pins-map')!
    try {
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Home · 1 Fixture St')), 'native basket loads')
      screen.press(visibleButton(screen, 'Home · 1 Fixture St')!)
      await screen.settle()
      screen.press(screen.byTestID('native-checkout-pins')!)
      await screen.settle()
      screen.press(map(), 'onPress', { latitude: 34.0501, longitude: -118.2401 })
      await screen.settle()
      screen.press(screen.byTestID('native-pins-save')!)
      await screen.waitFor(() => screen.texts().includes('Dropoff'), 'the dropoff pin is saved')
      screen.press(visibleButton(screen, 'Work · 9 Office Ave')!)
      await screen.settle()
      screen.press(screen.byTestID('native-checkout-pins')!)
      await screen.settle()
      expect(map().props.region.center).toEqual({ latitude: 34.06, longitude: -118.25 })
      expect(map().props.markers[0].geometry).toEqual([34.06, -118.25])
      screen.press(screen.byTestID('native-pins-cancel')!)
      await screen.settle()
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotes.length === 1, 'the total is reviewed')
      expect(quotes[0]).toMatchObject({ deliveryAddressId: 5 })
      expect(quotes[0].pins).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native checkout offers time cards and books a slot from the schedule sheet', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativetimesfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('times-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
    }])
    const quotes: any[] = []
    const slots = ['2026-12-05T18:00:00Z', '2026-12-05T18:30:00Z']
    const nextDaySlot = '2026-12-06T19:00:00Z'
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', market: 'los-angeles', offersPickup: true, prepTimeMinutes: 15 } } }
        if (path === '/api/addresses')
          return { data: [] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', timeZone: 'America/Los_Angeles', days: [
            { date: '2026-12-05', slots },
            { date: '2026-12-06', slots: [nextDaySlot] },
          ] } }
        quotes.push(JSON.parse(String(request.body)))
        return { data: { subtotalCents: 1000, totalCents: 1100 } }
      },
    })
    const shown = (id: string) => isNativeVisible(screen, id)
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-checkout-time-schedule')), 'the time cards load')
      const pickup = screen.byTestID('native-checkout-fulfilment-pickup')
      expect(pickup?.props.accessibilityRole).toBe('button')
      expect(pickup?.props.accessibilityLabel).toBe('Pickup')
      expect(pickup?.props.accessibilityState).toEqual({ selected: true })
      expect(screen.byTestID('native-checkout-time-priority')).toBeFalsy()
      expect(screen.byTestID('native-checkout-time-standard')?.props.accessibilityState).toEqual({ selected: true })
      expect(screen.texts()).toContain('Earliest: 10:00 AM')
      expect(shown('native-schedule-sheet')).toBe(false)

      await screen.settle()
      screen.press(screen.byTestID('native-checkout-time-schedule')!)
      await screen.waitFor(() => shown('native-schedule-sheet'), 'the schedule sheet opens')
      expect(screen.texts()).toContain('Schedule pickup')
      const scroller = screen.byTestID('native-checkout-scroll')!
      const sheet = screen.byTestID('native-schedule-sheet')!
      const footer = screen.byTestID('native-schedule-actions')!
      const layout = screen.all().find(node => node.children.includes(scroller))
      const latestTabBarOptions = () => screen.bars.findLast(options => 'tabBarHidden' in options)
      expect(latestTabBarOptions()).toEqual({ tabBarHidden: true })
      expect(sheet.props.edges).toEqual(['top'])
      expect(footer.props.edges).toEqual(['bottom'])
      expect(scroller.style.display).toBe('none')
      // The sheet and its footer stand beside the hidden scroller, each in at
      // most a component wrapper, and the sheet's side of the screen still
      // stretches to fill it.
      const holds = (node: NativeNode, target: NativeNode): boolean => node === target
        || node.children.some(child => typeof child !== 'string' && holds(child, target))
      const besideScroller = (target: NativeNode) => layout?.children.find(child => typeof child !== 'string' && holds(child, target)) as NativeNode | undefined
      const fullHeight = () => layout!.children.filter(child => typeof child !== 'string' && child.style.display !== 'none' && Number(child.style.flex) > 0)
      expect(fullHeight().map(child => typeof child !== 'string' && child.id)).toEqual([besideScroller(sheet)!.id])
      expect(besideScroller(sheet)).toBeDefined()
      expect(Number(besideScroller(sheet)!.style.flex)).toBeGreaterThan(0)
      expect(besideScroller(footer)).toBeDefined()
      const slotList = screen.byTestID('native-schedule-slots')!
      expect(holds(sheet, slotList)).toBe(true)
      expect(slotList.props.scrollTarget).toEqual({ id: `native-schedule-slot-${slots[0]}`, animated: false })
      const firstSlot = screen.byTestID(`native-schedule-slot-${slots[0]}`)!
      function expectSlot(instant: string, selected: boolean) {
        const row = screen.byTestID(`native-schedule-slot-${instant}`)!
        expect(row.props.accessibilityState).toEqual({ selected })
        const icon = row.children.find((child): child is NativeNode => typeof child !== 'string' && child.type === 'Icon')
        expect(icon?.props.symbol).toBe(selected ? 'largecircle.fill.circle' : 'circle')
      }
      expectSlot(slots[0]!, false)
      expectSlot(slots[1]!, false)
      expect(firstSlot.props.accessibilityLabel).toMatch(/^10:00 AM (PST|GMT-8)$/)
      expect(screen.texts()).toContain(firstSlot.props.accessibilityLabel)
      const containsSave = (node: NativeNode): boolean => node.props.testID === 'native-schedule-save'
        || node.children.some(child => typeof child !== 'string' && containsSave(child))
      expect(containsSave(footer)).toBe(true)
      expect(screen.byTestID('native-schedule-save')?.props.disabled).toBe(true)
      expect(screen.byTestID('native-quote-order')?.props.disabled).toBe(true)
      screen.press(visibleButton(screen, screen.texts().find(text => text.startsWith('10:30 AM'))!)!)
      await screen.waitFor(() => screen.byTestID('native-schedule-save')?.props.disabled === false, 'a slot can be confirmed')
      expectSlot(slots[0]!, false)
      expectSlot(slots[1]!, true)
      const nextDay = screen.byTestID('native-schedule-day-2026-12-06')!
      screen.press(nextDay)
      await screen.waitFor(() => screen.texts().some(text => text.startsWith('11:00 AM')), 'the next day shows its own slot')
      expect(screen.byTestID('native-schedule-day-2026-12-06')?.props.accessibilityState?.selected).toBe(true)
      expect(screen.byTestID('native-schedule-slots')?.props.scrollTarget).toEqual({ id: `native-schedule-slot-${nextDaySlot}`, animated: false })
      expectSlot(nextDaySlot, false)
      expect(screen.byTestID('native-schedule-save')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-quote-order')!)
      expect(quotes).toEqual([])
      expect(screen.byTestID(`native-schedule-slot-${nextDaySlot}`)?.props.accessibilityLabel).toMatch(/^11:00 AM (PST|GMT-8)$/)
      screen.press(screen.byTestID(`native-schedule-slot-${nextDaySlot}`)!)
      await screen.settle()
      screen.press(screen.byTestID('native-schedule-save')!)
      await screen.waitFor(() => !shown('native-schedule-sheet'), 'saving closes the sheet')
      expect(fullHeight().map(child => typeof child !== 'string' && child.id)).toEqual([scroller.id])
      expect(latestTabBarOptions()).toEqual({ tabBarHidden: false })
      expect(screen.byTestID('native-checkout-time-schedule')?.props.accessibilityState).toEqual({ selected: true })
      screen.press(screen.byTestID('native-checkout-time-schedule')!)
      await screen.waitFor(() => shown('native-schedule-sheet'), 'the saved slot can be edited')
      expect(screen.byTestID('native-schedule-slots')?.props.scrollTarget).toEqual({ id: `native-schedule-slot-${nextDaySlot}`, animated: false })
      expectSlot(nextDaySlot, true)
      screen.press(visibleButton(screen, screen.texts().find(text => text.includes('Dec 5'))!)!)
      await screen.waitFor(() => screen.texts().some(text => text.startsWith('10:30 AM')), 'the original day’s slots return')
      screen.press(visibleButton(screen, screen.texts().find(text => text.startsWith('10:30 AM'))!)!)
      screen.press(screen.byTestID('native-schedule-cancel')!)
      await screen.waitFor(() => !shown('native-schedule-sheet'), 'cancelling leaves the saved time in place')
      expect(latestTabBarOptions()).toEqual({ tabBarHidden: false })

      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotes.length === 1, 'the scheduled order is quoted')
      expect(quotes[0]).toMatchObject({ fulfilment: 'pickup', scheduledFor: nextDaySlot })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a delivered order is rated on its own screen: courier, stars with their words, dishes and a review', async () => {
    const posts: any[] = []
    const rating = {
      business: { name: 'Fixture Kitchen', slug: 'fixture-kitchen', hue: 20 },
      courier: { name: 'Ana' }, orderType: 'DELIVERY', tipCents: 300, currency: 'usd',
      items: [{ id: 11, name: 'Fixture noodles', photo: null }], rated: null as any,
    }
    const screen = mountNativeScreen(await screens(), 'Rate', {
      appURL: origin,
      apiBase: origin,
      params: { code: 'fixture-token' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'rate-fixture-token', 'tipami.visitor': 'nativeratefixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        expect(path).toBe('/api/orders/track/fixture-token/rating')
        if (request?.method !== 'POST')
          return { data: rating }
        const body = JSON.parse(String(request.body))
        posts.push(body)
        return { data: { ...rating, rated: { stars: body.stars, storeTags: body.storeTags, courier: body.courier, body: body.body } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture noodles'), 'the order to rate loads')
      expect(screen.byTestID('native-rate-submit')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-rate-thumb-up')!)
      await screen.settle()
      screen.press(screen.byTestID('native-rate-courier-tag-friendly')!)
      screen.press(screen.byTestID('native-rate-star-5')!)
      await screen.settle()
      screen.press(screen.byTestID('native-rate-store-tag-fresh')!)
      screen.press(screen.byTestID('native-rate-star-2')!)
      await screen.settle()
      // Praise does not follow the rating down.
      expect(screen.byTestID('native-rate-store-tag-cold')?.style.display).not.toBe('none')
      screen.press(screen.byTestID('native-rate-store-tag-cold')!)
      screen.press(screen.byTestID('native-rate-item-down-11')!)
      screen.type(screen.byTestID('native-rate-body')!, ' Arrived lukewarm. ')
      await screen.settle()
      screen.press(screen.byTestID('native-rate-submit')!)
      await screen.waitFor(() => posts.length === 1 && screen.byTestID('native-rate-done')?.style.display !== 'none', 'the rating is sent')
      expect(posts[0]).toEqual({
        stars: 2, storeTags: ['cold'], body: 'Arrived lukewarm.',
        courier: { thumbs: 'up', tags: ['friendly'] }, items: [{ id: 11, rating: -1 }],
      })
      expect(screen.texts()).toEqual(expect.arrayContaining(['★★☆☆☆', 'Friendly service']))
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('checkout ignores a previous buyer’s delayed addresses and clears the entered draft', async () => {
    const firstAddress = { id: 1, label: 'First fixture', line: 'First street', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'los-angeles' }
    const nextAddress = { ...firstAddress, id: 2, label: 'Second fixture', line: 'Second street' }
    const firstAddresses = Promise.withResolvers<{ data: typeof firstAddress[] }>()
    const stored: Record<string, string> = { 'tipami.visitor': 'nativebuyerfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    for (const token of ['second-fixture', 'first-fixture']) {
      await api.saveToken(token)
      await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
        productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
      }])
    }
    let oldRequests = 0
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return secureStorage.get(String(args[0]))
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', offersDelivery: true, market: 'los-angeles' } } }
        if (path === '/api/addresses') {
          if (request.headers?.Authorization === 'Bearer first-fixture') {
            oldRequests++
            return firstAddresses.promise
          }
          expect(request.headers?.Authorization).toBe('Bearer second-fixture')
          return { data: [nextAddress] }
        }
        return { data: null }
      },
    })
    const switchBuyer = (token: string) => {
      secureStorage.set(sessionKey, token)
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
    }
    const addressLabel = (address: typeof firstAddress) => `${address.label} · ${address.line}`
    try {
      await screen.waitFor(() => oldRequests === 1, 'first buyer addresses are pending')
      switchBuyer('second-fixture')
      await screen.waitFor(() => screen.texts().includes(addressLabel(nextAddress)), 'second buyer sees their address')
      firstAddresses.resolve({ data: [firstAddress] })
      await screen.settle()
      expect(screen.texts()).toContain(addressLabel(nextAddress))
      expect(screen.texts()).not.toContain(addressLabel(firstAddress))

      const enterAddress = screen.ofType('Pressable').find(node => node.children.some(
        child => typeof child !== 'string' && child.type === 'Text' && child.children.includes('Use another address'),
      ))
      expect(enterAddress).toBeDefined()
      screen.press(enterAddress!)
      screen.type(screen.byTestID('native-address-street')!, 'New typed fixture street')
      const orderNote = () => screen.ofType('TextInput').find(node => node.props.placeholder === 'Note for the whole order')
      const notes = orderNote()
      expect(notes).toBeDefined()
      screen.type(notes!, 'New typed order note')
      await screen.settle()
      expect(screen.byTestID('native-address-street')?.props.value).toBe('New typed fixture street')
      expect(notes?.props.value).toBe('New typed order note')

      switchBuyer('first-fixture')
      await screen.waitFor(() => screen.texts().includes(addressLabel(firstAddress)), 'first buyer returns to their address book')
      expect(screen.byTestID('native-address-street')?.props.value).toBe('')
      expect(orderNote()?.props.value).toBe('')
    }
    finally {
      screen.unmount()
      firstAddresses.resolve({ data: [] })
    }
  }, 30_000)

  test('checkout still opens after reorder when order-times fails or menu hits a single transient network drop', async () => {
    const origin = 'https://tipami.test'
    const sessionKey = `tipami.session:${origin}`
    const basketKey = `tipami.checkout:${origin}:session:order-support:zur-schwebenden-laterne`
    const stored = new Map<string, string>([
      [sessionKey, 'tok:order-support'],
      ['tipami.visitor', '11111111222243338444555555555555'],
      [basketKey, JSON.stringify({
        currency: 'eur',
        basket: [{ key: '1', productId: 1, name: 'Schnitzel', quantity: 2, unitCents: 1450, modifierIds: [], labels: [], notes: '' }],
        placement: null,
        attempt: null,
      })],
    ])
    let menuCalls = 0
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'zur-schwebenden-laterne', fulfilment: 'pickup' },
      sessionTokenKey: sessionKey,
      secureStorage: Object.fromEntries(stored),
      api(path) {
        if (path.endsWith('/menu')) {
          menuCalls++
          if (menuCalls === 1)
            throw new Error('socket hang up')
          return { data: { business: { name: 'Zur Schwebenden Laterne', currency: 'eur', market: 'wuppertal', offersPickup: true, offersDelivery: true } } }
        }
        if (path.endsWith('/order-times'))
          throw new Error('order-times timed out')
        if (path === '/api/orders/quote')
          return { data: { subtotalCents: 2900, totalCents: 2900 } }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(
        () => screen.texts().includes('Zur Schwebenden Laterne') || Boolean(screen.byTestID('native-checkout-retry')),
        'checkout finishes loading',
      )
      expect(screen.texts()).toContain('Zur Schwebenden Laterne')
      expect(isNativeVisible(screen, 'native-quote-order')).toBe(true)
      expect(menuCalls).toBe(2)
      expect(screen.byTestID('native-checkout-retry')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)
})
