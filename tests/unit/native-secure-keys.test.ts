import { expect, test } from 'bun:test'
import { createNativeApi } from '../../resources/functions/native-api'
import { noteSecureKey, sweepSecureStorage, wipeSecureStorage, wipeSecureStorageAfterReinstall } from '../../resources/functions/native-secure-keys'
import { forgetNativeBrowserCheckout, forgetNativePaymentReturn, nativePaymentReturnPath, rememberNativePaymentReturn } from '../../resources/lib/native-payment-return'

/**
 * The phone's secure storage cannot list its keys, so what the app writes
 * there must be bounded by the app: noted lifetimes swept at launch, a full
 * wipe on sign-out, and a wipe after a reinstall.
 */

function keychain(initial: Record<string, string> = {}, withClear = true) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    secureStorage: {
      get: (key: string) => values.get(key) ?? null,
      set: (key: string, value: string) => { values.set(key, value) },
      setIfAbsent: (key: string, value: string) => {
        if (values.has(key))
          return false
        values.set(key, value)
        return true
      },
      delete: (key: string) => { values.delete(key) },
      ...(withClear ? { clear: () => values.clear() } : {}),
    },
  }
}

test('records outliving their lifetime are swept, and the rest stay', async () => {
  const host = keychain({ 'tipami.a': '1', 'tipami.b': '2', 'tipami.unnoted': '3' })
  await noteSecureKey(host, 'tipami.a', 1_000, 0)
  await noteSecureKey(host, 'tipami.b', 10_000, 0)
  expect(await sweepSecureStorage(host, 5_000)).toBe(1)
  expect([...host.values.keys()].sort()).toEqual(['tipami.b', 'tipami.secure.index', 'tipami.unnoted'])

  // Written again, a record lives on.
  await noteSecureKey(host, 'tipami.b', 10_000, 9_000)
  expect(await sweepSecureStorage(host, 12_000)).toBe(0)
  expect(await sweepSecureStorage(host, 20_000)).toBe(1)
  expect(host.values.has('tipami.secure.index')).toBe(false)
})

test('signing out wipes every key, with or without a host clear, but keeps the install ID', async () => {
  const origin = 'https://wipe.example.invalid'
  const session = `tipami.session:${origin}`
  for (const withClear of [true, false]) {
    const host = keychain({
      [session]: 'buyer-token',
      'tipami.visitor': 'guestfixture',
      'tipami.install': 'install-one',
      'tipami.tab:T1': 'tab-secret-fixture-0000000',
    }, withClear)
    await noteSecureKey(host, 'tipami.tab:T1', 60_000)
    await createNativeApi(host, origin).clearToken()
    expect([...host.values.keys()]).toEqual(['tipami.install'])
  }

  const plain = keychain({ 'tipami.install': 'kept' })
  await wipeSecureStorage(plain, [], false)
  expect(plain.values.size).toBe(0)
})

test('a reinstall clears what the previous install left in the Keychain; an upgrade does not', async () => {
  const plain = new Map<string, unknown>()
  const storage = {
    get: async <T>(key: string) => (plain.get(key) ?? null) as T | null,
    set: async (key: string, value: unknown) => { plain.set(key, value) },
  }
  let ids = 0
  const crypto = { randomUUID: async () => `install-${++ids}` }

  // An upgrade from a build without the ID: nothing to tell apart, nothing cleared.
  const upgraded = { ...keychain({ 'tipami.session:x': 'token' }), storage, crypto }
  expect(await wipeSecureStorageAfterReinstall(upgraded)).toBe(false)
  expect(upgraded.values.get('tipami.session:x')).toBe('token')
  expect(upgraded.values.get('tipami.install')).toBe('install-1')
  expect(plain.get('tipami.install')).toBe('install-1')

  // The next launch of the same install.
  expect(await wipeSecureStorageAfterReinstall(upgraded)).toBe(false)
  expect(upgraded.values.get('tipami.session:x')).toBe('token')

  // Deleted and installed again: plain storage is gone, the Keychain is not.
  plain.clear()
  expect(await wipeSecureStorageAfterReinstall(upgraded)).toBe(true)
  expect(upgraded.values.has('tipami.session:x')).toBe(false)
  expect(upgraded.values.get('tipami.install')).toBe('install-2')
  expect(plain.get('tipami.install')).toBe('install-2')
})

test('a payment return is deleted once followed, and an acknowledged checkout leaves nothing behind', async () => {
  const origin = 'https://payment-return.example.invalid'
  const host = { ...keychain(), crypto: { randomUUID: async () => '60be8a2e-d2bf-4b2a-a409-2bb088c81116' } }
  const buyer = { scope: 'session:fixture', current: async () => true }
  const api = { origin, bindExistingSession: async () => buyer } as never
  const ref = await rememberNativePaymentReturn(origin, host, buyer as never, '/checkout/a-shop?receipt=7')

  expect(await nativePaymentReturnPath(api, host, ref)).toBe('/checkout/a-shop?receipt=7')
  await forgetNativePaymentReturn(api, host, ref)
  expect(await nativePaymentReturnPath(api, host, ref)).toBeNull()

  // Acknowledging a payment lets its restore record go, and only when the
  // record still names it: a newer payment's record is kept.
  const pending = `tipami.pending-browser-checkout:${origin}:session:fixture`
  const second = await rememberNativePaymentReturn(origin, host, buyer as never, '/checkout/a-shop?receipt=8')
  await forgetNativeBrowserCheckout(origin, host, buyer as never, record => record.path.endsWith('?receipt=7'))
  expect(host.values.has(pending)).toBe(true)
  await forgetNativeBrowserCheckout(origin, host, buyer as never, record => record.path.endsWith('?receipt=8'))
  expect(host.values.has(pending)).toBe(false)
  expect([...host.values.keys()].filter(key => key.includes(':seen'))).toEqual([])
  expect(second).toMatch(/^[\da-f]{32}$/)
  expect(await sweepSecureStorage(host, Date.now() + 3 * 24 * 60 * 60_000)).toBeGreaterThan(0)
  expect([...host.values.keys()]).toEqual([])
})
