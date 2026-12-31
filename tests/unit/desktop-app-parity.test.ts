import type { NativeCraft } from '@stacksjs/stx/native'
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadMacosDesktop, validateMacosDesktop } from '@stacksjs/desktop-build'
import { compileScreenSource } from '@stacksjs/stx/native'
import desktop from '../../config/desktop'
import mobile from '../../config/mobile'
import { stripLocalePrefix } from '../../app/Shared/locale-path'
import {
  bindMacosDesktopRouter,
  DESKTOP_ROUTES,
  isMacosDesktop,
  normalizeTipamiPath,
  openDesktopRoute,
  resolveNativeRoute,
  setupMacosDesktopChrome,
  updateDesktopDockBadge,
} from '../../resources/functions/native-desktop'

const ROOT = process.cwd()

describe('Tipami macOS desktop optimization and full cross-app parity', () => {
  test('desktop enables MapKit, Dock menu, and traffic lights and shares the native screens with mobile', async () => {
    const resolved = await loadMacosDesktop(ROOT, desktop.macos.version)
    expect(resolved).not.toBeNull()
    expect(validateMacosDesktop(resolved!)).toEqual([])
    expect(resolved!.appName).toBe('Tipami')
    expect(resolved!.urlSchemes).toEqual(['tipami'])
    expect(desktop.macos.maps).toBe(true)
    expect(desktop.macos.window?.titlebarStyle).toBe('transparent')
    expect(desktop.macos.window?.trafficLights).toEqual([18, 18])
    expect(desktop.macos.shareStorage?.auth_token).toMatch(/^tipami\.session:https?:\/\//)
    expect(desktop.macos.dockMenu?.length).toBeGreaterThanOrEqual(8)
    expect([...resolved!.nativeScreens].sort()).toEqual([...new Set(Object.values(mobile.ios.nativeScreens!)), 'Settings'].sort())
    expect(resolved!.nativeScreens).toContain('HomeKitchens')
    expect(resolved!.nativeScreens).toContain('Admin')
    expect(resolved!.nativeScreens).toContain('PaymentReturn')
    expect(resolved!.nativeScreens).toContain('Settings')
    expect(existsSync(join(ROOT, 'resources/native/Settings.stx'))).toBe(true)
    const unprefixed = Object.keys(mobile.ios.nativeScreens!).filter(path => stripLocalePrefix(path) === path)
    expect(Object.keys(DESKTOP_ROUTES).sort()).toEqual(unprefixed.sort())

    for (const screen of Object.values(mobile.ios.nativeScreens!)) {
      const file = join(ROOT, 'resources/native', `${screen}.stx`)
      expect(existsSync(file)).toBe(true)
      const source = readFileSync(file, 'utf8')
      expect(source).toContain('<NativeDesktopChrome')
      expect(source.includes('ui.desktopWrap') || source.includes('ui.desktopNarrow')).toBe(true)
    }
  })

  test('resolveNativeRoute parses static, dynamic, query, and tipami:// deep links', () => {
    expect(normalizeTipamiPath('tipami://places/nonna-pia?group=ABC')).toBe('/places/nonna-pia?group=ABC')
    expect(normalizeTipamiPath('https://tipami.org/discover?rescue=1', 'https://tipami.org/')).toBe('/discover?rescue=1')

    expect(resolveNativeRoute('/')).toEqual({ screen: 'Home', params: {}, path: '/' })
    expect(resolveNativeRoute('/discover?rescue=1&q=ramen')).toEqual({
      screen: 'Discover',
      params: { rescue: '1', q: 'ramen' },
      path: '/discover?rescue=1&q=ramen',
    })
    expect(resolveNativeRoute('/places/nonna-pia?table=t4')).toEqual({
      screen: 'Place',
      params: { slug: 'nonna-pia', table: 't4' },
      path: '/places/nonna-pia?table=t4',
    })
    expect(resolveNativeRoute('/operator/nonna-pia')).toEqual({
      screen: 'Operator',
      params: { slug: 'nonna-pia' },
      path: '/operator/nonna-pia',
    })
    expect(resolveNativeRoute('/home-kitchens')).toEqual({ screen: 'HomeKitchens', params: {}, path: '/home-kitchens' })
    expect(resolveNativeRoute('/admin')).toEqual({ screen: 'Admin', params: {}, path: '/admin' })
    expect(resolveNativeRoute('tipami://people/chris')).toEqual({
      screen: 'Person',
      params: { handle: 'chris' },
      path: '/people/chris',
    })
  })

  test('web links open a screen only on the app\'s own site, and loopback hosts only in a development build', () => {
    const site = 'https://shop.example/'
    expect(normalizeTipamiPath('https://shop.example/discover?rescue=1', site)).toBe('/discover?rescue=1')
    expect(normalizeTipamiPath('https://www.shop.example/discover', site)).toBe('/discover')
    // No hard-coded host: tipami.org is foreign to a build for another site.
    expect(normalizeTipamiPath('https://tipami.org/discover', site)).toBe('')
    expect(normalizeTipamiPath('https://shop.example/discover')).toBe('')
    expect(normalizeTipamiPath('http://shop.example/discover', site)).toBe('')
    expect(normalizeTipamiPath('http://localhost:3000/discover', site)).toBe('')
    expect(normalizeTipamiPath('https://127.0.0.1/discover', site)).toBe('')

    const environment = process.env.NODE_ENV
    process.env.NODE_ENV = 'development'
    try {
      expect(normalizeTipamiPath('http://localhost:3000/discover', site)).toBe('/discover')
      expect(normalizeTipamiPath('http://127.0.0.1/places/a', site)).toBe('/places/a')
      expect(normalizeTipamiPath('http://shop.example/discover', site)).toBe('/discover')
      expect(normalizeTipamiPath('http://evil.example/discover', site)).toBe('')
    }
    finally {
      process.env.NODE_ENV = environment
    }
  })

  test('the macOS router maps paths to named screens for native push and replace', () => {
    const pushed: Array<{ screen: string, params?: Record<string, unknown> }> = []
    const replaced: Array<{ screen: string, params?: Record<string, unknown> }> = []
    const iosOpened: string[] = []

    const macHost = {
      platform: 'macos',
      capabilities: { desktop: true, navigation: true, browser: true, share: true },
      navigation: {
        push: (screen: string, params?: Record<string, unknown>) => {
          pushed.push({ screen, params })
          return screen
        },
        open: (p: string) => p,
        replace: (screen: string, params: Record<string, unknown>) => {
          replaced.push({ screen, params })
          return screen
        },
      },
    } as unknown as NativeCraft

    expect(isMacosDesktop(macHost)).toBe(true)
    bindMacosDesktopRouter(macHost)

    macHost.navigation.open('/places/nonna-pia?group=XYZ')
    openDesktopRoute(macHost, 'tipami://operator/nonna-pia')
    openDesktopRoute(macHost, 'tipami://payment-return?ref=ref')
    macHost.navigation.replace('/checkout/nonna-pia?receipt=7')
    expect(pushed).toEqual([
      { screen: 'Place', params: { slug: 'nonna-pia', group: 'XYZ' } },
      { screen: 'Operator', params: { slug: 'nonna-pia' } },
      { screen: 'PaymentReturn', params: { ref: 'ref' } },
    ])
    expect(replaced).toEqual([{ screen: 'Checkout', params: { slug: 'nonna-pia', receipt: '7' } }])

    const iosHost = {
      platform: 'ios',
      navigation: {
        open: (p: string) => { iosOpened.push(p); return p },
        push: () => { throw new Error('iOS should keep native open()') },
      },
    } as unknown as NativeCraft
    expect(isMacosDesktop(iosHost)).toBe(false)
    bindMacosDesktopRouter(iosHost)
    iosHost.navigation.open('/discover')
    expect(iosOpened).toEqual(['/discover'])
  })

  test('setupMacosDesktopChrome installs Go menus, routes shortcuts/deep links in-window, and updates Dock badge', async () => {
    const menus: unknown[] = []
    const pushed: Array<{ screen: string, params?: Record<string, unknown> }> = []
    const openedWindows: Array<Record<string, unknown>> = []
    const badges: number[] = []
    let onCommandCb: ((id: string) => void) | null = null
    let onOpenUrlCb: ((urls: string[]) => void) | null = null
    let onMessageCb: ((message: unknown, from: string) => void) | null = null

    const host = {
      platform: 'macos',
      capabilities: { desktop: true, navigation: true },
      navigation: {
        push: (screen: string, params?: Record<string, unknown>) => { pushed.push({ screen, params }); return screen },
        open: (path: string) => path,
      },
      desktop: {
        openWindow: async (options: Record<string, unknown>) => { openedWindows.push(options); return { name: String(options.name || 'settings') } },
        setMenus: async (m: unknown[]) => { menus.push(...m); return true },
        onCommand: (cb: (id: string) => void) => { onCommandCb = cb; return () => {} },
        onOpenURL: (cb: (urls: string[]) => void) => { onOpenUrlCb = cb; return () => {} },
        onMessage: (cb: (message: unknown, from: string) => void) => { onMessageCb = cb; return () => {} },
        takeOpenedURLs: async () => [],
        focus: async () => {},
        setBadge: async (count: number) => { badges.push(count); return true },
      },
    } as unknown as NativeCraft

    const stop = setupMacosDesktopChrome(host)
    expect(menus.length).toBe(1)
    onCommandCb?.('nav:/home-kitchens')
    onCommandCb?.('nav:/admin')
    onCommandCb?.('settings')
    onOpenUrlCb?.(['tipami://operator/nonna-pia'])
    onMessageCb?.({ type: 'tipami:open-route', path: '/orders' }, 'settings')
    updateDesktopDockBadge(host, 2)
    stop()

    expect(pushed).toEqual([
      { screen: 'HomeKitchens', params: {} },
      { screen: 'Admin', params: {} },
      { screen: 'Operator', params: { slug: 'nonna-pia' } },
      { screen: 'Orders', params: {} },
    ])
    expect(openedWindows).toEqual([
      expect.objectContaining({ name: 'settings', route: 'Settings', titlebarStyle: 'transparent' }),
    ])
    expect(badges).toEqual([2])
  })

  test('NativeDesktopChrome compiles cleanly into Craft native IR with search and all nav destinations', async () => {
    const compiled = await compileScreenSource(
      `<View><NativeDesktopChrome active="home" :showBack="true" /></View>`,
      join(ROOT, 'resources/native/_DesktopChromeCheck.stx'),
      { root: ROOT, componentsDir: join(ROOT, 'resources/components') },
    )
    const unexpected = compiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
    expect(unexpected).toEqual([])
    const serialized = JSON.stringify(compiled.document)
    expect(serialized).toContain('desktop-chrome-search')
    expect(serialized).toContain('desktop-chrome-back')
    expect(serialized).toContain('desktop-chrome-brand')
    expect(serialized).toContain('desktop-chrome-refresh')
    expect(serialized).toContain('desktop-chrome-settings')
  })

  test('every Tipami feature can be followed and managed across all native screens', async () => {
    const expected: Record<string, string[]> = {
      Operator: ['native-operator-tab-insights', 'native-operator-tab-growth', 'native-operator-story', 'native-operator-rescue', 'native-operator-loyalty', 'native-operator-referrals'],
      // The place screen renders its menu and its group order through components.
      Place: ['native-menu-diet-filters', 'native-group-qr'],
      Orders: ['native-orders-filters', 'native-orders-search'],
      Saved: ['native-saved-filters', 'native-saved-search'],
      Account: ['native-account-home-kitchens', 'native-account-admin'],
    }
    for (const [screen, ids] of Object.entries(expected)) {
      const path = join(ROOT, 'resources/native', `${screen}.stx`)
      const compiled = await compileScreenSource(readFileSync(path, 'utf8'), path, { root: ROOT, componentsDir: join(ROOT, 'resources/components') })
      const serialized = JSON.stringify(compiled.document)
      for (const id of ids)
        expect({ screen, id, rendered: serialized.includes(`"${id}"`) }).toEqual({ screen, id, rendered: true })
    }
  }, 60_000)
})
