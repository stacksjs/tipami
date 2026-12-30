import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { SESSION_SNAPSHOT } from '../../resources/functions/native-api'
import { readNativeCartIndex } from '../../resources/lib/buyer-storage'
import { nativeCheckout } from '../../resources/lib/native-checkout'
import { mountNativeScreen } from '../support/native-screen'

const origin = 'https://tipami.org'
const sessionTokenKey = `tipami.session:${origin}`
const index = `tipami.carts.index:${origin}:session:first`
const key = `tipami.checkout:${origin}:session:first:a-shop`
const line = { key: 'pizza', name: 'Pizza', labels: [], unitCents: 800, quantity: 2, productId: 1, notes: '', modifierIds: [] }
const draft = { basket: [line], placement: null, attempt: null }
const pending = { ...draft, placement: { placementKey: 'waiting' } }
const bundle = compileNativeBundle({
  screens: { Carts: join(process.cwd(), 'resources/native/Carts.stx') },
  initialScreen: 'Carts',
  root: process.cwd(),
})

async function openCart(value: (typeof draft & { currency?: string }) | typeof pending | Record<string, string>, refuseWrite = false, offline = false) {
  const screen = mountNativeScreen((await bundle).code, 'Carts', {
    platform: 'ios',
    appURL: origin,
    apiBase: origin,
    sessionTokenKey,
    secureStorage: {
      [sessionTokenKey]: 'fixture:first',
      'tipami.visitor': 'a'.repeat(32),
      ...('basket' in value ? {
        [index]: JSON.stringify([{ slug: 'a-shop', itemCount: 2, subtotalCents: 1600 }]),
        [key]: JSON.stringify(value),
      } : value),
    },
    native(module, method, args) {
      if (refuseWrite && module === 'SecureStorage' && method === 'set' && args[0] === key)
        return false
    },
    api: path => !offline && path.startsWith('/api/carts/hydrate')
      ? { data: { 'a-shop': { name: 'Pizza House', currency: 'usd' } } }
      : { data: [] },
  })
  screen.appear()
  try {
    await screen.waitFor(() => screen.texts().includes(offline ? 'a-shop' : 'Pizza House'), 'the merchant appears')
  }
  catch (error) {
    screen.unmount()
    throw error
  }
  return screen
}

test.each(['eur', ''])('offline Carts keeps the saved currency or shows only the count (%s)', async (currency) => {
  const screen = await openCart({ ...draft, currency }, false, true)
  try {
    const content = screen.texts().join(' ')
    expect(content).not.toContain('$')
    expect(content).toContain(currency ? '€16.00' : '2 items')
  }
  finally {
    screen.unmount()
  }
}, 15_000)

test('a pending native cart offers receipt recovery instead of removal', async () => {
  const screen = await openCart(pending)
  try {
    expect(screen.texts()).toContain('Order not yet confirmed')
    expect(screen.byTestID('native-cart-remove-a-shop')).toBeFalsy()
    screen.press(screen.byTestID('native-cart-view-a-shop')!)
    await screen.waitFor(() => screen.opened.includes('/checkout/a-shop'), 'return to checkout recovery')
    expect(JSON.parse(screen.secureStorage[key]!)).toEqual(pending)
  }
  finally {
    screen.unmount()
  }
}, 15_000)

test('a checkout submitted after Carts opened stays visible and cannot be undone', async () => {
  const screen = await openCart(draft)
  try {
    screen.secureStorage[key] = JSON.stringify(pending)
    screen.press(screen.byTestID('native-cart-remove-a-shop')!)
    await screen.waitFor(() => screen.texts().includes('Order not yet confirmed'), 'pending order stays visible')
    expect(screen.byTestID('native-carts-undo-action')).toBeFalsy()
    expect(JSON.parse(screen.secureStorage[key]!)).toEqual(pending)
  }
  finally {
    screen.unmount()
  }
}, 15_000)

test.each(['restore', 'changed', 'switch'])('native cart Undo respects the current buyer and basket (%s)', async (action) => {
  const screen = await openCart(draft)
  try {
    screen.press(screen.byTestID('native-cart-remove-a-shop')!)
    await screen.waitFor(() => Boolean(screen.byTestID('native-carts-undo-action')), 'offer undo only after removal')
    expect(JSON.parse(screen.secureStorage[key]!).basket).toEqual([])
    if (action === 'switch') {
      screen.setSessionToken('fixture:second')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => !screen.byTestID('native-carts-undo-action'), 'old buyer undo dismissed')
      expect(screen.texts().join(' ')).not.toContain('Pizza House')
      expect(screen.secureStorage[key.replace(':first:', ':second:')]).toBeUndefined()
      return
    }
    const expected = action === 'changed' ? { ...draft, basket: [{ ...line, quantity: 4 }] } : draft
    if (action === 'changed')
      screen.secureStorage[key] = JSON.stringify(expected)
    screen.press(screen.byTestID('native-carts-undo-action')!)
    await screen.waitFor(() => !screen.byTestID('native-carts-undo-action'), 'undo finished')
    expect(JSON.parse(screen.secureStorage[key]!)).toEqual(expected)
    if (action === 'restore')
      await screen.waitFor(() => screen.texts().includes('Pizza House'), 'restored cart returns')
  }
  finally {
    screen.unmount()
  }
}, 15_000)

test('native Carts keeps a basket visible when secure storage rejects removal', async () => {
  const screen = await openCart(draft, true)
  try {
    screen.press(screen.byTestID('native-cart-remove-a-shop')!)
    await screen.waitFor(() => screen.texts().includes('Could not save your changes. Try again.'), 'explain the failed save')
    expect(screen.texts()).toContain('Pizza House')
    expect(screen.byTestID('native-carts-undo-action')).toBeFalsy()
    expect(JSON.parse(screen.secureStorage[key]!)).toEqual(draft)
  }
  finally {
    screen.unmount()
  }
}, 15_000)

test('a failed native cart read explains how to retry without discarding the saved basket', async () => {
  const screen = await openCart(draft)
  try {
    const original = screen.secureStorage[index]!
    screen.disappear()
    screen.secureStorage[index] = '{'
    screen.appear()
    await screen.waitFor(() => Boolean(screen.byTestID('native-carts-retry')), 'a failed cart read offers retry')
    expect(screen.texts()).toContain('Could not load your carts.')
    expect(screen.texts()).not.toContain('No active carts yet')
    screen.secureStorage[index] = original
    screen.press(screen.byTestID('native-carts-retry')!)
    await screen.waitFor(() => screen.texts().includes('Pizza House'), 'retry restores the screen')
    expect(JSON.parse(screen.secureStorage[key]!)).toEqual(draft)
  }
  finally {
    screen.unmount()
  }
}, 15_000)

test.each(['normal', 'false', 'throw'])('Carts reopens a placed order after interruption until its tracking loads (%s index write)', async (failure) => {
  let refused = false
  const saved: Record<string, string> = {}
  const host = {
    secureStorage: {
      get: (name: string) => saved[name],
      set(name: string, value: string) {
        if (failure !== 'normal' && !refused && name === index && JSON.parse(saved[key]!).attempt) {
          refused = true
          if (failure === 'throw')
            throw new Error('Index unavailable')
          return false
        }
        saved[name] = value
      },
    },
    crypto: { randomUUID: async () => '11111111-2222-4333-8444-555555555555' },
  }
  const receipt = { orderId: 12, trackingToken: 'receipt-only', fulfilment: 'pickup' }
  let submissions = 0
  const buyer = {
    scope: 'session:first',
    current: async () => true,
    async send(path: string) {
      if (path === '/api/orders') {
        submissions++
        return { status: 201, ok: true, body: { data: receipt } }
      }
      return { status: 200, ok: true, body: { data: { state: 'payment_intent_created', receipt, failure: null } } }
    },
  }
  const reopen = () => nativeCheckout({ origin, bindSession: async () => buyer }, host, 'a-shop')
  await reopen().saveBasket([line], [], 'eur')
  expect((await reopen().read()).currency).toBe('eur')
  expect(JSON.parse(saved[index]!)[0].currency).toBe('eur')
  await reopen().place({ businessSlug: 'a-shop', fulfilment: 'pickup', lines: [line] }, 1600)
  expect((await reopen().read()).basket).toEqual([])
  expect(saved[index]).not.toContain(receipt.trackingToken)
  expect(await readNativeCartIndex(host.secureStorage, origin, buyer)).toMatchObject([{ slug: 'a-shop', itemCount: 0 }])
  expect(refused).toBe(failure !== 'normal')
  expect(JSON.parse(saved[index]!)[0]).toMatchObject({ itemCount: 0, recovery: true })
  const screen = await openCart(saved)
  try {
    expect(screen.bars.some(options => options.title === 'Carts')).toBe(true)
    expect(screen.texts()).not.toContain('Carts')
    expect(screen.byTestID('native-carts-orders-btn')).toBeDefined()
    expect(screen.texts()).toContain('Order placed')
    expect(screen.texts()).not.toContain('Order not yet confirmed')
    expect(screen.byTestID('native-cart-remove-a-shop')).toBeFalsy()
    screen.press(screen.byTestID('native-cart-view-a-shop')!)
    await screen.waitFor(() => screen.opened.includes('/checkout/a-shop'), 'return to the receipt')
    expect((await reopen().status())?.receipt).toEqual(receipt)
    expect(submissions).toBe(1)
    await reopen().acknowledgeTrackedReceipt('another-order')
    expect(await readNativeCartIndex(host.secureStorage, origin, buyer)).toHaveLength(1)
    await reopen().acknowledgeTrackedReceipt(receipt.trackingToken)
    expect(await readNativeCartIndex(host.secureStorage, origin, buyer)).toEqual([])
  }
  finally {
    screen.unmount()
  }
}, 15_000)
