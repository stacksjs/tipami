import type { NativeCraft } from '@stacksjs/stx/native'
import { stripLocalePrefix } from '../../app/Shared/locale-path'
import { onNativeLanguageChange } from './native-language'
import { nativeText } from './native-messages'

/**
 * Tipami macOS Desktop runtime adapter.
 *
 * Connects shared `resources/native/*.stx` screens to Craft's AppKit host:
 * - Resolves Tipami URL routes (`/places/:slug`, `/discover?q=...`, `tipami://...`)
 *   into Craft's native in-window navigation stack (`craft.navigation.push`)
 * - Registers native macOS menus, keyboard shortcuts, Dock menu commands, and Dock badge
 */

export const DESKTOP_ROUTES: Record<string, string> = {
  '/': 'Home',
  '/discover': 'Discover',
  '/search': 'Search',
  '/carts': 'Carts',
  '/community': 'Community',
  '/places/:slug': 'Place',
  '/people/:handle': 'Person',
  '/lists/:slug': 'List',
  '/checkout/:slug': 'Checkout',
  '/payment-return': 'PaymentReturn',
  '/t/:token': 'Table',
  '/saved': 'Saved',
  '/orders': 'Orders',
  '/shares': 'Shares',
  '/home-kitchens': 'HomeKitchens',
  '/track': 'Track',
  '/rate': 'Rate',
  '/account': 'Account',
  '/courier': 'Courier',
  '/operator/:slug': 'Operator',
  '/admin': 'Admin',
}

export interface ResolvedDesktopRoute {
  screen: string
  params: Record<string, string>
  path: string
}

export const DESKTOP_SETTINGS_WINDOW = {
  name: 'settings',
  route: 'Settings',
  title: 'Settings',
  titlebarStyle: 'transparent' as const,
  width: 780,
  height: 560,
  minWidth: 680,
  minHeight: 460,
} as const

export async function openDesktopSettingsWindow(
  craft: NativeCraft | undefined | null,
  pane?: string,
): Promise<boolean> {
  if (!craft)
    return false
  if (isMacosDesktop(craft) && typeof craft.desktop?.openWindow === 'function') {
    try {
      await craft.desktop.openWindow({
        ...DESKTOP_SETTINGS_WINDOW,
        title: nativeText(craft, 'desktop_app.settings_title'),
        params: pane ? { pane } : undefined,
      })
      return true
    }
    catch {}
  }
  openDesktopRoute(craft, '/account')
  return false
}

export function isMacosDesktop(craft: Pick<NativeCraft, 'platform'> | undefined | null): boolean {
  return craft?.platform === 'macos'
}

const FORBIDDEN_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1'])

/**
 * A build from the dev server. The native compiler defines `NODE_ENV` as
 * `production` for every build that ships (it minifies them) and as
 * `development` only for an unminified dev-server bundle.
 */
function developmentBuild(): boolean {
  return process.env.NODE_ENV === 'development'
}

/**
 * Whether a web link may open a screen: one on the app's own site (`app.url`,
 * which the build takes from `APP_URL`) or its `www.` twin, over https. The
 * loopback hosts, and plain http, only in a development build.
 */
function ownSiteLink(parsed: URL, appUrl: string | undefined): boolean {
  const host = parsed.hostname.toLowerCase()
  if (developmentBuild() && LOOPBACK_HOSTS.has(host))
    return true
  if (parsed.protocol !== 'https:' && !developmentBuild())
    return false
  let own = ''
  try {
    own = appUrl ? new URL(appUrl).hostname.toLowerCase() : ''
  }
  catch {
    return false
  }
  const bare = own.replace(/^www\./, '')
  return Boolean(bare) && (host === bare || host === `www.${bare}`)
}

/**
 * Normalize a `tipami://...` link, or a link to the app's own site, to an
 * in-app route path. `appUrl` is the app's site (`craft.app.url`); without it
 * only `tipami://` links and bare paths resolve.
 */
export function normalizeTipamiPath(raw: string, appUrl?: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed)
    return '/'
  const stripLocale = (path: string) => stripLocalePrefix(path)
  if (trimmed.startsWith('/'))
    return stripLocale(trimmed)
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'tipami:') {
      const host = parsed.hostname ? `/${parsed.hostname}` : ''
      const rest = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
      return stripLocale(`${host}${rest}${parsed.search}` || '/')
    }
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && ownSiteLink(parsed, appUrl)) {
      return stripLocale(`${parsed.pathname || '/'}${parsed.search}`)
    }
    return ''
  }
  catch {
    // Fall through to bare screen name check
  }
  return trimmed
}

/** Resolve any Tipami app path or deep link to a native screen name and params. */
export function resolveNativeRoute(rawPath: string, appUrl?: string): ResolvedDesktopRoute | null {
  const normalized = normalizeTipamiPath(rawPath, appUrl)
  if (!normalized)
    return null
  const [rawPathname = '/', rawSearch = ''] = normalized.split('?', 2)
  const pathname = rawPathname.length > 1 && rawPathname.endsWith('/') ? rawPathname.slice(0, -1) : (rawPathname || '/')
  const params: Record<string, string> = Object.create(null)
  if (rawSearch) {
    const searchParams = new URLSearchParams(rawSearch)
    let paramCount = 0
    searchParams.forEach((value, key) => {
      if (paramCount >= 24 || FORBIDDEN_PARAM_KEYS.has(key) || key.length > 64)
        return
      params[key] = value.slice(0, 512)
      paramCount++
    })
  }

  if (DESKTOP_ROUTES[pathname]) {
    return { screen: DESKTOP_ROUTES[pathname], params, path: normalized }
  }

  const segments = pathname.split('/').filter(Boolean)
  const patterns = Object.entries(DESKTOP_ROUTES).sort((a, b) => b[0].length - a[0].length)
  for (const [pattern, screen] of patterns) {
    const patSegments = pattern.split('/').filter(Boolean)
    if (patSegments.length !== segments.length)
      continue
    let matched = true
    const extracted: Record<string, string> = { ...params }
    for (let i = 0; i < patSegments.length; i++) {
      const pat = patSegments[i]
      const seg = segments[i]
      if (!pat || !seg) {
        matched = false
        break
      }
      if (pat.startsWith(':')) {
        try {
          extracted[pat.slice(1)] = decodeURIComponent(seg)
        }
        catch {
          extracted[pat.slice(1)] = seg
        }
      }
      else if (pat !== seg) {
        matched = false
        break
      }
    }
    if (matched)
      return { screen, params: extracted, path: normalized }
  }

  const knownScreens = new Set(Object.values(DESKTOP_ROUTES))
  if (knownScreens.has(normalized))
    return { screen: normalized, params, path: normalized }

  return null
}

const boundHosts = new WeakSet<object>()

/**
 * Resolves Tipami URL routes (`/places/:slug`, `/discover?rescue=1`, `tipami://...`)
 * and dispatches them into Craft's native AppKit in-window navigation stack.
 */
export function openDesktopRoute(craft: NativeCraft | undefined | null, rawPath: string): string {
  const normalized = normalizeTipamiPath(rawPath, craft?.app?.url)
  if (!craft?.navigation)
    return normalized
  const resolved = resolveNativeRoute(normalized)
  if (resolved && typeof craft.navigation.push === 'function') {
    craft.navigation.push(resolved.screen, resolved.params)
    return resolved.path
  }
  if (typeof craft.navigation.open === 'function')
    craft.navigation.open(normalized)
  return normalized
}

/**
 * Resolves paths and query parameters for AppKit's named screen navigation.
 */
export function bindMacosDesktopRouter(craft: NativeCraft | undefined | null): void {
  if (!craft || !isMacosDesktop(craft) || !craft.navigation || boundHosts.has(craft as unknown as object))
    return
  boundHosts.add(craft as unknown as object)

  const origOpen = typeof craft.navigation.open === 'function'
    ? craft.navigation.open.bind(craft.navigation)
    : undefined
  const origReplace = craft.navigation.replace?.bind(craft.navigation)

  const appUrl = craft.app?.url
  craft.navigation.open = (path: string) => {
    const resolved = resolveNativeRoute(path, appUrl)
    if (resolved && typeof craft.navigation.push === 'function') {
      craft.navigation.push(resolved.screen, resolved.params)
      return resolved.path
    }
    return origOpen ? origOpen(path) : path
  }
  if (origReplace) {
    craft.navigation.replace = (path, params) => {
      const resolved = resolveNativeRoute(path, appUrl)
      return resolved ? origReplace(resolved.screen, { ...resolved.params, ...params }) : origReplace(path, params)
    }
  }
}

/**
 * Registers Tipami's native macOS menu bar, keyboard shortcuts, Dock commands, and URL scheme routing.
 * Returns a cleanup function suitable for `onMount` or `mobile-app.ts`.
 */
export function setupMacosDesktopChrome(
  craft: NativeCraft | undefined | null,
  options: { onFocusSearch?: () => void } = {},
): () => void {
  if (!craft || !isMacosDesktop(craft) || !craft.desktop)
    return () => {}

  bindMacosDesktopRouter(craft)

  const desktop = craft.desktop
  const say = (key: string) => nativeText(craft, key)
  const setMenus = () => void desktop.setMenus([
    {
      label: say('desktop_app.menu_go'),
      items: [
        { id: 'nav:/', label: say('nav.home'), shortcut: 'cmd+1', icon: 'house.fill' },
        { id: 'nav:/discover', label: say('desktop_app.menu_discover'), shortcut: 'cmd+2', icon: 'magnifyingglass' },
        { id: 'nav:/discover?rescue=1', label: say('tipami_features.rescue_tab'), shortcut: 'cmd+shift+r', icon: 'bag.badge.plus' },
        { id: 'nav:/community', label: say('nav.community'), shortcut: 'cmd+3', icon: 'person.2.fill' },
        { id: 'nav:/saved', label: say('desktop_app.menu_saved'), shortcut: 'cmd+4', icon: 'heart.fill' },
        { id: 'nav:/orders', label: say('nav.orders'), shortcut: 'cmd+5', icon: 'bag.fill' },
        { id: 'nav:/account', label: say('desktop_app.menu_account'), shortcut: 'cmd+6', icon: 'person.crop.circle.fill' },
        { separator: true },
        { id: 'nav:/shares', label: say('desktop_app.menu_shares'), shortcut: 'cmd+7', icon: 'leaf.fill' },
        { id: 'nav:/home-kitchens', label: say('desktop_app.menu_home_kitchens'), shortcut: 'cmd+8', icon: 'flame.fill' },
        { id: 'nav:/courier', label: say('desktop_app.menu_courier'), shortcut: 'cmd+shift+c', icon: 'bicycle' },
        { id: 'nav:/admin', label: say('desktop_app.menu_admin'), shortcut: 'cmd+shift+a', icon: 'slider.horizontal.3' },
        { separator: true },
        { id: 'focus-search', label: say('desktop_app.menu_search'), shortcut: 'cmd+k', icon: 'magnifyingglass' },
        { id: 'refresh', label: say('desktop_app.menu_reload'), shortcut: 'cmd+r', icon: 'arrow.clockwise' },
      ],
    },
  ]).catch(() => {})
  setMenus()
  const stopLanguage = craft.snapshots ? onNativeLanguageChange(craft, setMenus) : () => {}

  const openPath = (path: string) => {
    openDesktopRoute(craft, path)
  }

  const stopCommand = desktop.onCommand((id: string) => {
    if (id.startsWith('nav:')) {
      openPath(id.slice(4))
      return
    }
    if (id === 'settings') {
      void openDesktopSettingsWindow(craft)
      return
    }
    if (id === 'focus-search') {
      if (options.onFocusSearch)
        options.onFocusSearch()
      else
        void desktop.focus('desktop-chrome-search').catch(() => openPath('/discover'))
    }
    // 'refresh' belongs to the screen in front: NativeDesktopChrome answers it.
  })

  const handleUrls = (urls: string[]) => {
    for (const raw of urls) {
      const normalized = normalizeTipamiPath(raw, craft.app?.url)
      if (normalized && resolveNativeRoute(normalized)) {
        openPath(normalized)
        break
      }
    }
  }

  const stopOpenUrl = desktop.onOpenURL(handleUrls)
  const stopMessage = typeof desktop.onMessage === 'function'
    ? desktop.onMessage((message) => {
        if (
          message
          && typeof message === 'object'
          && (message as { type?: unknown }).type === 'tipami:open-route'
          && typeof (message as { path?: unknown }).path === 'string'
        ) {
          openPath((message as { path: string }).path)
        }
      })
    : () => {}
  void desktop.takeOpenedURLs().then(handleUrls).catch(() => {})

  return () => {
    stopLanguage()
    stopCommand()
    stopOpenUrl()
    stopMessage()
  }
}

export function updateDesktopDockBadge(craft: NativeCraft | undefined | null, count: number): void {
  if (!craft || !isMacosDesktop(craft) || !craft.desktop?.setBadge)
    return
  void craft.desktop.setBadge(Math.max(0, Math.floor(count))).catch(() => {})
}
