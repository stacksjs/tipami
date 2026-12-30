import { afterEach, expect, test } from 'bun:test'
import { browserCartKey, browserCartIdentity, nativeBuyerKeys, readNativeCartIndex } from '../../resources/lib/buyer-storage'
import { readAllActiveCarts } from '../../resources/functions/cart-badge'

const origin = 'https://tipami.org'
const originalLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

afterEach(() => {
  if (originalLocal)
    Object.defineProperty(globalThis, 'localStorage', originalLocal)
  else
    delete (globalThis as any).localStorage
})

test('every native record a buyer keeps is named after the server and that buyer', () => {
  const first = nativeBuyerKeys(origin, { scope: 'user:1' })
  const second = nativeBuyerKeys(origin, { scope: 'visitor:abc' })
  const staging = nativeBuyerKeys('https://staging.tipami.org', { scope: 'user:1' })
  const named = (keys: ReturnType<typeof nativeBuyerKeys>) => [
    keys.checkout('kitchen'),
    keys.cartIndex,
    keys.cartIndexRetry,
    keys.rescue(4),
    keys.paymentReturn('ref'),
    keys.browserCheckout,
    keys.recentSearches,
  ]

  for (const key of named(first))
    expect(key).toContain(`${origin}:user:1`)
  for (const [index, key] of named(first).entries()) {
    expect(named(second)[index]).not.toBe(key)
    expect(named(staging)[index]).not.toBe(key)
  }
  // The checkout record keeps the name earlier builds wrote, so an update keeps the basket.
  expect(first.checkout('kitchen')).toBe(`tipami.checkout:${origin}:user:1:kitchen`)
  expect(first.cartIndex).toBe(`tipami.carts.index:${origin}:user:1`)
})

test('the cart index reads only this buyer’s baskets, and survives a damaged record', async () => {
  const buyer = { scope: 'user:1' }
  const values = new Map<string, string>([
    [nativeBuyerKeys(origin, buyer).cartIndex, JSON.stringify([
      { slug: 'kitchen', savedAt: 5, itemCount: 2, subtotalCents: 1200, lineSummary: '2x Soup' },
      { slug: 'empty', savedAt: 4, itemCount: 0, subtotalCents: 0 },
      { itemCount: 3 },
      null,
    ])],
    [nativeBuyerKeys(origin, { scope: 'user:2' }).cartIndex, JSON.stringify([{ slug: 'theirs', itemCount: 9 }])],
  ])
  const store = { get: (key: string) => values.get(key) ?? null }

  expect(await readNativeCartIndex(store, origin, buyer)).toEqual([
    { slug: 'kitchen', savedAt: 5, itemCount: 2, subtotalCents: 1200, lineSummary: '2x Soup' },
  ])
  expect(await readNativeCartIndex(store, origin, { scope: 'user:3' })).toEqual([])
  values.set(nativeBuyerKeys(origin, buyer).cartIndex, '{not json')
  expect(await readNativeCartIndex(store, origin, buyer)).toEqual([])
  expect(await readNativeCartIndex(undefined, origin, buyer)).toEqual([])
  await expect(readNativeCartIndex(store, origin, buyer, { strict: true })).rejects.toThrow()
  await expect(readNativeCartIndex(undefined, origin, buyer, { strict: true })).rejects.toThrow('Cart storage unavailable')
  values.set(nativeBuyerKeys(origin, buyer).cartIndex, '{}')
  await expect(readNativeCartIndex(store, origin, buyer, { strict: true })).rejects.toThrow('Invalid cart index')
})

test('Carts distinguishes a table from a regular basket at the same restaurant', () => {
  expect(browserCartKey('kitchen')).toBe('tipami.cart.kitchen')
  expect(browserCartKey('kitchen', '7')).toBe('tipami.cart.kitchen.tab.7')
  expect(browserCartIdentity(browserCartKey('kitchen'))).toEqual({ slug: 'kitchen', storageKey: 'kitchen', tabId: null })
  expect(browserCartIdentity(browserCartKey('kitchen', '7'))).toEqual({ slug: 'kitchen', storageKey: 'kitchen.tab.7', tabId: 7 })
  for (const invalid of ['0', 'x', '7.tab.8', '9007199254740992'])
    expect(browserCartIdentity(browserCartKey('kitchen', invalid))).toBeNull()
  expect(browserCartIdentity('tipami.visitor')).toBeNull()

  const map = new Map<string, string>([
    [browserCartKey('kitchen'), JSON.stringify({ savedAt: Date.now(), lines: [{ productId: 1, name: 'Soup', quantity: 1, unitCents: 500 }] })],
    [browserCartKey('kitchen', '7'), JSON.stringify({ savedAt: Date.now(), lines: [{ productId: 2, name: 'Tea', quantity: 1, unitCents: 300 }] })],
  ])
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      get length() { return map.size },
      key: (index: number) => [...map.keys()][index] ?? null,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value) },
      removeItem: (key: string) => { map.delete(key) },
    },
  })

  expect(readAllActiveCarts().map(cart => cart.storageKey).sort()).toEqual(['kitchen', 'kitchen.tab.7'])
})
