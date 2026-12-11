const SW_VERSION = 'tipami-v1'
const TILE_CACHE = `${SW_VERSION}-tiles`
const STATIC_CACHE = `${SW_VERSION}-static`
const BROWSER_FALLBACK = '/offline/browser.html'
const MAX_TILE_ENTRIES = 600

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then(cache =>
      cache.add(new Request(BROWSER_FALLBACK, { cache: 'reload' })),
    ).then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(key => key.startsWith('tipami-') && key !== TILE_CACHE && key !== STATIC_CACHE)
          .map(key => caches.delete(key)),
      ),
    ).then(() => self.clients.claim()),
  )
})

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName)
  const keys = await cache.keys()
  if (keys.length <= maxEntries)
    return
  await Promise.all(keys.slice(0, keys.length - maxEntries).map(key => cache.delete(key)))
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET')
    return

  const accept = request.headers.get('accept') || ''
  if (accept.includes('text/event-stream'))
    return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin)
    return

  // Immutable self-hosted vector tiles: cache-first with bounded LRU cap.
  if (url.pathname.startsWith('/api/tiles/')) {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const hit = await cache.match(request)
        if (hit)
          return hit
        const response = await fetch(request)
        if (response.ok && response.status === 200) {
          cache.put(request, response.clone()).then(() => trimCache(TILE_CACHE, MAX_TILE_ENTRIES)).catch(() => undefined)
        }
        return response
      }),
    )
    return
  }

  // Never intercept dynamic API endpoints or SSE streams.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/'))
    return

  // Document navigations: network-first with offline fallback.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const fallback = await caches.match(BROWSER_FALLBACK, { cacheName: STATIC_CACHE })
        return fallback || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } })
      }),
    )
  }
})
