import type { NativeApiHost } from './native-api'

/**
 * Keeping the phone's secure storage from only ever growing.
 *
 * Craft's secure storage (the iOS Keychain, Android's keystore-encrypted
 * preferences) can get, set and delete a key, and clear them all, but it
 * cannot list them. Records named after a payment, an order, a restaurant or
 * a buyer's scope were written and never found again. Three things bound it:
 *
 * - Records with a lifetime are noted in an index kept in secure storage
 *   itself (key names carry the buyer's scope, so they stay out of plain
 *   storage), and every launch deletes what has outlived its lifetime.
 * - Signing out clears all of it.
 * - The Keychain survives deleting the app on iOS, so a reinstall would find
 *   the previous install's sign-in and records. An install ID is kept in both
 *   plain storage (removed with the app) and secure storage; a secure ID with
 *   no matching plain one means this is a new install, and the secure store
 *   is cleared before anything reads it again.
 */

const INDEX_KEY = 'tipami.secure.index'
const INSTALL_KEY = 'tipami.install'
const INDEX_LIMIT = 400

const HOUR = 60 * 60_000
const DAY = 24 * HOUR

/** How long each kind of record is worth keeping when nothing comes back for it. */
export const SECURE_LIFETIMES = {
  /** A system-browser payment's way back into the app. */
  paymentReturn: DAY,
  /** The checkout a browser payment belongs to, for Android's lost callbacks. */
  browserCheckout: 2 * DAY,
  /** A basket at one restaurant, and the list of them. */
  basket: 30 * DAY,
  /** A rescue bag reservation attempt. */
  rescueAttempt: 2 * DAY,
  /** A dine-in tab's secret. */
  tabSecret: 2 * DAY,
} as const

type SecureStore = NonNullable<NativeApiHost['secureStorage']>
type SecureHost = { secureStorage?: SecureStore }

let indexWrites: Promise<unknown> = Promise.resolve()

function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = indexWrites.then(work, work)
  indexWrites = next.catch(() => {})
  return next
}

async function readIndex(store: SecureStore): Promise<Record<string, number>> {
  try {
    const raw = await Promise.resolve(store.get(INDEX_KEY))
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    return Object.fromEntries(Object.entries(parsed).filter(([, at]) => Number.isFinite(at))) as Record<string, number>
  }
  catch {
    return {}
  }
}

async function writeIndex(store: SecureStore, index: Record<string, number>): Promise<void> {
  if (Object.keys(index).length === 0)
    await Promise.resolve(store.delete?.(INDEX_KEY))
  else
    await Promise.resolve(store.set?.(INDEX_KEY, JSON.stringify(index)))
}

/**
 * Note a key just written, to be deleted `lifetimeMs` from now unless it is
 * written (noted) again. Never throws: a record that is not noted is only
 * kept until sign-out.
 */
export function noteSecureKey(host: SecureHost, key: string, lifetimeMs: number, now = Date.now()): Promise<void> {
  const store = host.secureStorage
  if (!store?.set || !store.delete)
    return Promise.resolve()
  return serial(async () => {
    const index = await readIndex(store)
    index[key] = now + lifetimeMs
    // Bounded: past the limit the records closest to expiring go first.
    const overflow = Object.entries(index).sort((a, b) => a[1] - b[1]).slice(0, Math.max(0, Object.keys(index).length - INDEX_LIMIT))
    for (const [old] of overflow) {
      await Promise.resolve(store.delete?.(old))
      delete index[old]
    }
    await writeIndex(store, index)
  }).catch(() => {})
}

/** Delete a record and its note. */
export function forgetSecureKey(host: SecureHost, key: string): Promise<void> {
  const store = host.secureStorage
  if (!store?.delete)
    return Promise.resolve()
  return serial(async () => {
    await Promise.resolve(store.delete?.(key))
    const index = await readIndex(store)
    if (key in index) {
      delete index[key]
      await writeIndex(store, index)
    }
  })
}

/** Delete every noted record that has outlived its lifetime. Answers how many went. */
export function sweepSecureStorage(host: SecureHost, now = Date.now()): Promise<number> {
  const store = host.secureStorage
  if (!store?.delete)
    return Promise.resolve(0)
  return serial(async () => {
    const index = await readIndex(store)
    let removed = 0
    for (const [key, expiresAt] of Object.entries(index)) {
      if (expiresAt > now)
        continue
      await Promise.resolve(store.delete?.(key))
      delete index[key]
      removed++
    }
    if (removed)
      await writeIndex(store, index)
    return removed
  }).catch(() => 0)
}

/**
 * Remove everything this app keeps in secure storage, keeping only the
 * install ID (which is not about anyone). Falls back to the keys it knows
 * on a host without `clear`.
 */
export function wipeSecureStorage(host: SecureHost, known: string[] = [], keepInstall = true): Promise<void> {
  const store = host.secureStorage
  if (!store)
    return Promise.resolve()
  return serial(async () => {
    const install = keepInstall ? await Promise.resolve(store.get(INSTALL_KEY)).catch(() => null) : null
    const index = await readIndex(store)
    if (typeof store.clear === 'function')
      await Promise.resolve(store.clear())
    // The keys it knows go one by one as well, so the sign-in never outlives
    // a clear the host did not carry out.
    for (const key of [...Object.keys(index), ...known, INDEX_KEY])
      await Promise.resolve(store.delete?.(key))
    if (typeof install === 'string' && install)
      await Promise.resolve(store.set?.(INSTALL_KEY, install))
  })
}

interface InstallHost extends SecureHost {
  storage?: {
    get: <T = unknown>(key: string) => Promise<T | null>
    set: (key: string, value: unknown) => Promise<unknown>
  }
  crypto?: { randomUUID: () => Promise<string> }
}

/**
 * On a new install, clear what an earlier install of the app left in the
 * Keychain. Answers true when it did. Run at launch, before the sweep.
 */
export async function wipeSecureStorageAfterReinstall(host: InstallHost): Promise<boolean> {
  const store = host.secureStorage
  const plain = host.storage
  if (!store?.set || !plain)
    return false
  const secureId = await Promise.resolve(store.get(INSTALL_KEY)).catch(() => undefined)
  const plainId = await plain.get<string>(INSTALL_KEY).catch(() => undefined)
  if (secureId === undefined || plainId === undefined)
    return false
  if (typeof secureId === 'string' && secureId && secureId === plainId)
    return false

  // A secure ID this install's plain storage never saw is the previous
  // install's. No secure ID at all is a first launch (or a build from before
  // the ID), which leaves nothing to tell apart and nothing is cleared.
  const reinstalled = typeof secureId === 'string' && secureId !== '' && secureId !== plainId
  if (reinstalled)
    await wipeSecureStorage(host, [], false)
  const id = typeof plainId === 'string' && plainId && !reinstalled ? plainId : await host.crypto?.randomUUID().catch(() => '') ?? ''
  if (!id)
    return reinstalled
  await Promise.resolve(store.set(INSTALL_KEY, id))
  await plain.set(INSTALL_KEY, id)
  return reinstalled
}
