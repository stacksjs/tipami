import type { NativeApi, NativeApiHost } from '../functions/native-api'
import { forgetSecureKey, noteSecureKey, SECURE_LIFETIMES } from '../functions/native-secure-keys'

type Buyer = NonNullable<Awaited<ReturnType<NativeApi['bindExistingSession']>>>
type Destination = `/checkout/${string}` | `/track?${string}` | `/places/${string}?group=${string}`

const RETURN_REF = /^[\da-f]{32}$/
const RETURN_DESTINATION = /^(?:\/checkout\/[\w%.-]+\?receipt=[1-9]\d*|\/places\/[\w%.-]+\?group=[a-z0-9]{20,40}|\/track\?code=[\w%.-]+)$/
const RETURN_LIFETIME = 30 * 60_000

interface BrowserReturn {
  path: Destination
  expiresAt: number
  shareUuid?: string
}

function returnKey(origin: string, buyer: Buyer, ref: string): string {
  return `tipami.payment-return:${origin}:${buyer.scope}:${ref}`
}

export function nativeBasketKey(origin: string, buyer: Buyer, slug: string): string {
  return `tipami.checkout:${origin}:${buyer.scope}:${slug}`
}

function checkoutKey(origin: string, buyer: Buyer): string {
  return `tipami.pending-browser-checkout:${origin}:${buyer.scope}`
}

export async function rememberNativePaymentReturn(
  origin: string,
  host: NativeApiHost,
  buyer: Buyer,
  path: Destination,
  shareUuid?: string,
): Promise<string> {
  const uuid = await host.crypto?.randomUUID()
  const ref = uuid?.replaceAll('-', '').toLowerCase() ?? ''
  if (!RETURN_REF.test(ref) || !host.secureStorage?.set || !await buyer.current())
    throw new Error('Secure payment could not open. Try again.')
  const record: BrowserReturn = { path, shareUuid, expiresAt: Date.now() + RETURN_LIFETIME }
  await host.secureStorage.set(returnKey(origin, buyer, ref), JSON.stringify(record))
  await noteSecureKey(host, returnKey(origin, buyer, ref), SECURE_LIFETIMES.paymentReturn)
  if (path.startsWith('/checkout/') || (path.startsWith('/places/') && shareUuid)) {
    await host.secureStorage.set(checkoutKey(origin, buyer), JSON.stringify(record))
    await noteSecureKey(host, checkoutKey(origin, buyer), SECURE_LIFETIMES.browserCheckout)
  }
  return ref
}

export async function nativePaymentReturnPath(
  api: Pick<NativeApi, 'origin' | 'bindExistingSession'>,
  host: NativeApiHost,
  ref: string,
): Promise<Destination | null> {
  if (!RETURN_REF.test(ref))
    return null
  const buyer = await api.bindExistingSession()
  if (!buyer)
    return null
  const key = returnKey(api.origin, buyer, ref)
  const raw = await host.secureStorage?.get(key)
  if (typeof raw !== 'string' || !await buyer.current())
    return null
  const stored: { path?: Destination, expiresAt?: number } | null = JSON.parse(raw)
  if (typeof stored?.expiresAt !== 'number' || stored.expiresAt <= Date.now()) {
    await forgetSecureKey(host, key)
    return null
  }
  return stored.path && RETURN_DESTINATION.test(stored.path) ? stored.path : null
}

/** The app followed a payment's way back: the record has done its job. */
export async function forgetNativePaymentReturn(
  api: Pick<NativeApi, 'origin' | 'bindExistingSession'>,
  host: NativeApiHost,
  ref: string,
): Promise<void> {
  if (!RETURN_REF.test(ref))
    return
  const buyer = await api.bindExistingSession()
  if (buyer)
    await forgetSecureKey(host, returnKey(api.origin, buyer, ref))
}

export function nativePaymentBrowserPath(path: `/${string}`, ref: string): `/${string}` {
  const [page, grant] = path.split('#')
  return `${page}?return=${encodeURIComponent(ref)}#${grant}` as `/${string}`
}

/**
 * Let go of the browser payment Android would otherwise restore, once the
 * screen it returns to has shown it. Only a record that `matches` goes: a
 * newer payment written meanwhile names something else and is kept.
 */
export async function forgetNativeBrowserCheckout(origin: string, host: NativeApiHost, buyer: Buyer, matches: (record: BrowserReturn) => boolean): Promise<void> {
  const key = checkoutKey(origin, buyer)
  const raw = await host.secureStorage?.get(key)
  if (typeof raw !== 'string')
    return
  const record: BrowserReturn | null = JSON.parse(raw)
  if (record && matches(record) && await buyer.current() && await host.secureStorage?.get(key) === raw)
    await forgetSecureKey(host, key)
}

async function confirmedGroupPayment(buyer: Buyer, code: string, slug: string, uuid: string) {
  const path = '/api/groups/' + code + '/split/'
  const result = await buyer.send(path + 'mine', 'GET')
  const bill = result.body?.data
  if (!result.ok || bill?.businessSlug !== slug || bill?.share?.uuid !== uuid)
    return false
  if (bill.receipt?.reference === uuid && ['paid', 'refunded'].includes(bill.share.status))
    return true
  if (bill.status !== 'locked' || bill.share.status !== 'pending' || !bill.hasCard || !await buyer.current())
    return false
  // Recovery can only reconcile an existing intent. Never start a new charge.
  const verified = await buyer.send(path + encodeURIComponent(uuid) + '/card', 'POST', { verify: true })
  return verified.ok && verified.body?.data?.paid === true
}

/** The placed checkout's attempt, from the receipt this device keeps for it. */
async function confirmedOrderPayment(host: NativeApiHost, api: Pick<NativeApi, 'origin'>, buyer: Buyer, slug: string, orderId: number): Promise<boolean> {
  const basket = await host.secureStorage?.get(nativeBasketKey(api.origin, buyer, slug))
  const attempt = typeof basket === 'string' ? JSON.parse(basket)?.attempt : null
  if (attempt?.orderId !== orderId || typeof attempt.placementKey !== 'string' || !/^[\da-f-]{36}$/i.test(attempt.placementKey))
    return false
  const result = await buyer.send(`/api/checkout/attempts/${attempt.placementKey}`, 'GET')
  return result.ok && result.body?.data?.receipt?.orderId === orderId && result.body.data.state === 'succeeded'
}

/**
 * Android can restore the original task without delivering the browser
 * callback. A payment that went through while the app was away is opened on
 * the screen it was made from, until that screen has shown it (which lets
 * the record go: see forgetNativeBrowserCheckout).
 */
export function restoreNativeBrowserCheckout(host: NativeApiHost & {
  platform: string
  navigation: { open: (path: Destination) => unknown }
}, api: Pick<NativeApi, 'origin' | 'bindExistingSession'>): () => void {
  if (host.platform !== 'android')
    return () => {}

  let disposed = false
  async function restore() {
    const buyer = await api.bindExistingSession()
    if (!buyer)
      return
    const key = checkoutKey(api.origin, buyer)
    const raw = await host.secureStorage?.get(key)
    if (typeof raw !== 'string')
      return
    const record: BrowserReturn | null = JSON.parse(raw)
    if (record && Number.isFinite(record.expiresAt) && record.expiresAt <= Date.now() && await host.secureStorage?.get(key) === raw) {
      await forgetSecureKey(host, key)
      return
    }
    if (!record || !Number.isFinite(record.expiresAt) || record.expiresAt <= Date.now() || !await buyer.current() || disposed)
      return
    const unchanged = async () => await host.secureStorage?.get(key) === raw && await buyer.current() && !disposed
    const group = record.path.match(/^\/places\/([\w%.-]+)\?group=([a-z0-9]{20,40})$/)
    if (group) {
      const slug = decodeURIComponent(group[1]!)
      const code = group[2]!
      const uuid = record.shareUuid
      if (!uuid || !/^[\w-]+$/.test(uuid))
        return
      const relevant = async () => {
        const basket = await host.secureStorage?.get(nativeBasketKey(api.origin, buyer, slug))
        return typeof basket === 'string' && JSON.parse(basket)?.group?.code === code && await unchanged()
      }
      if (await relevant() && await confirmedGroupPayment(buyer, code, slug, uuid) && await relevant())
        await host.navigation.open(record.path)
      return
    }
    const receipt = record.path.match(/^\/checkout\/([\w%.-]+)\?receipt=([1-9]\d*)$/)
    if (receipt && await confirmedOrderPayment(host, api, buyer, decodeURIComponent(receipt[1]!), Number(receipt[2])) && await unchanged())
      await host.navigation.open(record.path)
  }
  void restore().catch(() => {})
  return () => { disposed = true }
}
