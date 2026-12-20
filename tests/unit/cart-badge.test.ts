import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readActiveCartBadge, readAllActiveCarts, removeStoredCart, restoreStoredCartRaw } from '../../resources/functions/cart-badge'

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const carts = new Map<string, string>()
const slug = 'nonna-pia'
const key = 'tipami.cart.' + slug
const draft = { savedAt: Date.now(), lines: [{ productId: 1, name: 'Soup', quantity: 1, unitCents: 500 }] }
const pending = { ...draft, attemptPending: true, placementKey: 'submitted-order' }

beforeEach(() => {
  carts.clear()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      get length() { return carts.size },
      key: (i: number) => [...carts.keys()][i],
      getItem: (k: string) => carts.get(k) ?? null,
      setItem: (k: string, v: string) => carts.set(k, v),
      removeItem: (k: string) => carts.delete(k),
    },
  })
})

afterEach(() => {
  if (original)
    Object.defineProperty(globalThis, 'localStorage', original)
  else
    Reflect.deleteProperty(globalThis, 'localStorage')
})

test('Remove rechecks a checkout submitted after the carts page loaded', () => {
  carts.set(key, JSON.stringify(draft))
  expect(readAllActiveCarts()).toHaveLength(1)
  carts.set(key, JSON.stringify(pending))
  expect(removeStoredCart(slug)).toBeNull()
  expect(carts.get(key)).toBe(JSON.stringify(pending))
})

test('Undo restores the removed cart only while its place is still empty', () => {
  const raw = JSON.stringify(draft)
  carts.set(key, raw)
  expect(removeStoredCart(slug)).toBe(raw)
  expect(carts.has(key)).toBe(false)
  restoreStoredCartRaw(slug, raw)
  expect(carts.get(key)).toBe(raw)
  for (const replacement of [pending, { ...draft, placementKey: 'another-basket' }]) {
    carts.set(key, JSON.stringify(replacement))
    restoreStoredCartRaw(slug, raw)
    expect(carts.get(key)).toBe(JSON.stringify(replacement))
  }
})

test('a pending receipt remains reachable without items or a recent draft, even beside a malformed cart', () => {
  const savedAt = Date.now() - 7 * 86_400_000
  carts.set('tipami.cart.bad', '{')
  carts.set('tipami.cart.old', JSON.stringify({ ...draft, savedAt }))
  carts.set(key, JSON.stringify({ ...pending, savedAt, lines: [] }))
  const visible = readAllActiveCarts()
  expect(visible).toMatchObject([{ slug, attemptPending: true, itemCount: 0 }])
  expect(visible[0]).not.toHaveProperty('placementKey')
})

test('a table round stays distinct from pickup at the same restaurant', () => {
  carts.set(key, JSON.stringify(draft))
  carts.set(`${key}.tab.41`, JSON.stringify(pending))
  const visible = readAllActiveCarts()
  expect(visible).toHaveLength(2)
  expect(readActiveCartBadge()).toMatchObject({ storeCount: 1, count: 2 })
  expect(visible.find(cart => cart.tabId === 41)).toMatchObject({ slug, storageKey: `${slug}.tab.41`, attemptPending: true })
  expect(visible.find(cart => cart.tabId === null)).toMatchObject({ slug, storageKey: slug, attemptPending: false })
})
