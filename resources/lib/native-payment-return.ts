import type { NativeApi, NativeApiHost } from '../functions/native-api'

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
  if (path.startsWith('/checkout/') || (path.startsWith('/places/') && shareUuid))
    await host.secureStorage.set(checkoutKey(origin, buyer), JSON.stringify(record))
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
    await host.secureStorage?.delete?.(key)
    return null
  }
  return stored.path && RETURN_DESTINATION.test(stored.path) ? stored.path : null
}

export function nativePaymentBrowserPath(path: `/${string}`, ref: string): `/${string}` {
  const [page, grant] = path.split('#')
  return `${page}?return=${encodeURIComponent(ref)}#${grant}` as `/${string}`
}

export async function acknowledgeNativeBrowserCheckout(origin: string, host: NativeApiHost, buyer: Buyer, orderId: number) {
  const key = checkoutKey(origin, buyer)
  const raw = await host.secureStorage?.get(key)
  if (typeof raw !== 'string')
    return
  const record: BrowserReturn | null = JSON.parse(raw)
  if (record?.path.endsWith(`?receipt=${orderId}`) && await buyer.current())
    await host.secureStorage?.set?.(`${key}:seen:${orderId}`, '1')
}

export async function acknowledgeNativeGroupPayment(origin: string, host: NativeApiHost, buyer: Buyer, code: string, uuid: string) {
  const key = checkoutKey(origin, buyer)
  const raw = await host.secureStorage?.get(key)
  if (typeof raw !== 'string')
    return
  const record: BrowserReturn | null = JSON.parse(raw)
  if (record?.shareUuid === uuid && record.path.endsWith('?group=' + code) && await buyer.current())
    await host.secureStorage?.set?.(`${key}:seen:share:${uuid}`, '1')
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

/** Android can restore the original task without delivering the browser callback. */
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
    if (!record || !Number.isFinite(record.expiresAt) || record.expiresAt <= Date.now() || !await buyer.current() || disposed)
      return
    const group = record.path.match(/^\/places\/([\w%.-]+)\?group=([a-z0-9]{20,40})$/)
    if (group) {
      const slug = decodeURIComponent(group[1]!)
      const code = group[2]!
      const uuid = record.shareUuid
      if (!uuid || !/^[\w-]+$/.test(uuid))
        return
      const relevant = async () => {
        const basket = await host.secureStorage?.get(nativeBasketKey(api.origin, buyer, slug))
        return typeof basket === 'string' && JSON.parse(basket)?.group?.code === code
          && await host.secureStorage?.get(`${key}:seen:share:${uuid}`) !== '1'
          && await host.secureStorage?.get(key) === raw && await buyer.current() && !disposed
      }
      if (await relevant() && await confirmedGroupPayment(buyer, code, slug, uuid) && await relevant())
        await host.navigation.open(record.path)
      return
    }
    const orderId = record.path.match(/^\/checkout\/[\w%.-]+\?receipt=([1-9]\d*)$/)?.[1]
    if (!orderId || await host.secureStorage?.get(`${key}:seen:${orderId}`) === '1')
      return
    const status = await buyer.send(`/api/payment/${orderId}/native`, 'POST')
    if (status.ok && status.body?.data?.state === 'complete' && await host.secureStorage?.get(key) === raw && await buyer.current() && !disposed)
      await host.navigation.open(record.path)
  }
  void restore().catch(() => {})
  return () => { disposed = true }
}
