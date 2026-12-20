import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test'

/**
 * The browser keeps its session in the HttpOnly cookie the server sets, and
 * signing out forgets everything kept for the person who left.
 */

class MemoryStorage {
  readonly items = new Map<string, string>()
  get length() { return this.items.size }
  key(index: number) { return [...this.items.keys()][index] ?? null }
  getItem(key: string) { return this.items.get(key) ?? null }
  setItem(key: string, value: string) { this.items.set(key, String(value)) }
  removeItem(key: string) { this.items.delete(key) }
}

const local = new MemoryStorage()
const tab = new MemoryStorage()
const request = mock(async (_url: string, _init?: RequestInit) => Response.json({ data: { ok: true } }))
const previous = Object.getOwnPropertyDescriptors(globalThis)
let session: typeof import('../../resources/functions/session')

beforeAll(async () => {
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: new EventTarget() },
    location: { configurable: true, value: { origin: 'https://web-session.example.invalid', href: 'https://web-session.example.invalid/account', pathname: '/account', hash: '' } },
    localStorage: { configurable: true, value: local },
    sessionStorage: { configurable: true, value: tab },
    document: { configurable: true, value: { cookie: 'X-CSRF-Token=csrf-fixture', documentElement: { lang: 'en' } } },
    fetch: { configurable: true, value: request },
  })
  session = await import('../../resources/functions/session')
})

afterAll(() => {
  for (const key of ['window', 'location', 'localStorage', 'sessionStorage', 'document', 'fetch'] as const) {
    if (previous[key])
      Object.defineProperty(globalThis, key, previous[key])
    else
      delete (globalThis as Record<string, unknown>)[key]
  }
})

beforeEach(() => {
  local.items.clear()
  tab.items.clear()
  request.mockClear()
})

test('a browser sign-in keeps only a marker, and requests carry no bearer', async () => {
  await session.setAuthToken('real-bearer-from-login')
  const marker = session.authToken()
  expect(marker).toStartWith('signed-in:')
  expect([...local.items.values()].join(' ')).not.toContain('real-bearer-from-login')

  await session.setAuthToken('another-bearer')
  expect(session.authToken()).not.toBe(marker)

  await session.send('/api/account/link')
  await session.apiGet('/api/me')
  for (const [, init] of request.mock.calls) {
    const headers = new Headers(init?.headers)
    expect(headers.has('Authorization')).toBe(false)
    expect(init?.credentials).toBe('same-origin')
  }
  expect(new Headers(request.mock.calls[0]![1]?.headers).get('x-csrf-token')).toBe('csrf-fixture')
})

test('a bearer an older build left in storage is replaced by a marker when first read', () => {
  local.setItem('tipami.auth', 'legacy-bearer-token')
  const marker = session.authToken()
  expect(marker).toStartWith('signed-in:')
  expect(local.getItem('tipami.auth')).toBe(marker)
})

test('signing out forgets baskets, the guest identity and queued work, and keeps display preferences', async () => {
  const visitor = session.visitorToken()
  local.setItem('tipami.cart.a-shop', JSON.stringify({ savedAt: Date.now(), lines: [], placementKey: 'placement-fixture' }))
  local.setItem('tipami.rescue:scope:4', 'attempt')
  local.setItem('tipami.group.name', 'Sam')
  local.setItem('tipami.recent-searches', '["ramen"]')
  local.setItem('tipami.track.pending.3', '[]')
  local.setItem('tipami.theme', 'dark')
  local.setItem('tipami.a11y.v1', '{"text":"large"}')
  local.setItem('unrelated', 'kept')
  tab.setItem('tipami.social-invite', 'x')
  await session.setAuthToken('bearer')

  await session.clearAuthToken()
  session.forgetBrowserBuyer()

  expect([...local.items.keys()].sort()).toEqual(['tipami.a11y.v1', 'tipami.theme', 'unrelated'])
  expect(tab.items.size).toBe(0)
  expect(session.authToken()).toBe('')
  expect(session.visitorToken()).not.toBe(visitor)
})
