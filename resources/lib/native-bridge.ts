/**
 * Lightweight native Craft host detection for storefront web pages.
 *
 * Importing `@stacksjs/mobile` statically at the top level of shared web modules
 * (`session.ts`, `order-activity.ts`, `chrome.stx`) pulls the full native SDK
 * and its dependencies into every browser page's initial bundle, even though
 * browser visitors never have a native mobile host. Keeping these host-check
 * primitives zero-dependency lets browser pages skip ~160 KB of unused code
 * while preserving exact Craft iOS/Android bridge detection.
 */

interface CraftBridgeHost {
  craft?: Record<string, unknown>
  CraftAndroid?: unknown
  webkit?: { messageHandlers?: { craft?: unknown } }
  navigator?: Navigator
  document?: Document
  addEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener?: (type: string, listener: EventListenerOrEventListenerObject) => void
}

function craftHost(): CraftBridgeHost | undefined {
  if (typeof globalThis.window !== 'undefined')
    return globalThis.window as unknown as CraftBridgeHost
  const root = globalThis as unknown as CraftBridgeHost
  if (root && (root.craft !== undefined || root.CraftAndroid !== undefined || root.webkit?.messageHandlers?.craft !== undefined))
    return root
  return undefined
}

export function craftRoot(): Record<string, unknown> | undefined {
  const craft = craftHost()?.craft
  return craft && typeof craft === 'object' ? craft : undefined
}

function isIosUserAgent(nav?: Navigator, host: CraftBridgeHost | undefined = craftHost()): boolean {
  const target = nav ?? host?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined)
  const ua = target?.userAgent || ''
  if (/iPhone|iPad|iPod/.test(ua))
    return true
  if (!(/Macintosh/.test(ua) || target?.platform === 'MacIntel'))
    return false
  return (target?.maxTouchPoints ?? 0) > 1
    || Boolean(host && 'ontouchend' in host)
    || Boolean(host?.document && 'ontouchend' in host.document)
    || (typeof document !== 'undefined' && 'ontouchend' in document)
}

export function hasNativeMobileHost(): boolean {
  const host = craftHost()
  if (!host)
    return false
  if (host.CraftAndroid)
    return true
  const platform = craftRoot()?.platform
  if (platform === 'ios' || platform === 'android')
    return true
  return Boolean(host.webkit?.messageHandlers?.craft) && isIosUserAgent(host.navigator, host)
}

function bridgePending(): boolean {
  const host = craftHost()
  if (!host || host.craft)
    return false
  return Boolean(host.CraftAndroid || host.webkit?.messageHandlers?.craft)
}

export function whenBridgeReady(timeoutMs = 15_000): Promise<boolean> {
  const host = craftHost()
  if (host?.craft)
    return Promise.resolve(true)
  if (!host || !bridgePending() || typeof host.addEventListener !== 'function')
    return Promise.resolve(false)
  return new Promise((resolve) => {
    const onReady = () => {
      clearTimeout(timer)
      host.removeEventListener?.('craftReady', onReady)
      resolve(Boolean(host.craft))
    }
    const timer = setTimeout(onReady, timeoutMs)
    host.addEventListener?.('craftReady', onReady)
  })
}

const DEEP_LINK_SESSION_KEY = 'craft.deepLink.initial'
const BLOCKED_SCHEMES = ['javascript:', 'data:', 'vbscript:', 'file:', 'blob:']

function normalizeDeepLinkPath(raw: string): string | null {
  if (!raw || /[\x00-\x1F\x7F]/.test(raw))
    return null
  let url: URL
  try {
    url = new URL(raw)
  }
  catch {
    return null
  }
  const protocol = url.protocol.toLowerCase()
  if (BLOCKED_SCHEMES.includes(protocol) || url.username !== '' || url.password !== '')
    return null
  const suffix = `${url.search}${url.hash}`
  if (protocol === 'http:' || protocol === 'https:') {
    const origin = typeof globalThis.location !== 'undefined' ? globalThis.location.origin : ''
    if (!origin || url.origin !== origin)
      return null
    const pathname = `/${(url.pathname || '/').replace(/\\/g, '/').replace(/^\/+/, '')}`
    if (pathname.includes('..'))
      return null
    return `${pathname}${suffix}`
  }
  const combined = `/${[url.host, url.pathname.replace(/^\/+/, '')].filter(Boolean).join('/').replace(/\\/g, '/').replace(/\/{2,}/g, '/')}`
  if (combined.includes('..'))
    return null
  return `${combined}${suffix}`
}

/**
 * Subscribe to native Craft deep links without importing `@stacksjs/mobile` on web.
 */
export function followNativeDeepLinks(open: (path: string) => void): () => void {
  let disposed = false
  let unsubscribe: (() => void) | null = null

  const deliver = (raw: unknown) => {
    if (typeof raw !== 'string')
      return
    const path = normalizeDeepLinkPath(raw)
    if (path)
      open(path)
  }

  void whenBridgeReady().then(async (ready) => {
    if (!ready || disposed)
      return
    const deepLinks = craftRoot()?.deepLinks as {
      getInitialURL?: () => Promise<string | null | undefined>
      onLink?: (handler: (url: string, meta?: { initial?: boolean }) => void) => (() => void) | undefined
    } | undefined
    if (!deepLinks)
      return

    try {
      const initial = await deepLinks.getInitialURL?.()
      if (initial && !disposed) {
        let alreadyHandled = false
        try {
          alreadyHandled = sessionStorage.getItem(DEEP_LINK_SESSION_KEY) === initial
          if (!alreadyHandled)
            sessionStorage.setItem(DEEP_LINK_SESSION_KEY, initial)
        }
        catch {}
        if (!alreadyHandled)
          deliver(initial)
      }
    }
    catch {}

    if (disposed)
      return
    unsubscribe = deepLinks.onLink?.((url, meta) => {
      if (meta?.initial)
        return
      deliver(url)
    }) ?? null
  })

  return () => {
    disposed = true
    unsubscribe?.()
  }
}
