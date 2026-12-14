import type { NativeCraft } from '@stacksjs/stx/native'
import type { NativeApi, NativeApiHost } from '../functions/native-api'

type Buyer = NonNullable<Awaited<ReturnType<NativeApi['bindExistingSession']>>>
type Destination = `/checkout/${string}` | `/track?${string}` | `/group/${string}`

const RETURN_REF = /^[\da-f]{32}$/
const RETURN_DESTINATION = /^(?:\/checkout\/[\w%.-]+\?receipt=[1-9]\d*|\/track\?code=[\w%.-]+|\/group\/[a-z0-9]{20,40})$/
const RETURN_LIFETIME = 30 * 60_000

interface BrowserReturn {
  path: Destination
  expiresAt: number
}

function returnKey(origin: string, buyer: Buyer, ref: string): string {
  return `tipami.payment-return:${origin}:${buyer.scope}:${ref}`
}

function checkoutKey(origin: string, buyer: Buyer): string {
  return `tipami.pending-browser-checkout:${origin}:${buyer.scope}`
}

export async function rememberNativePaymentReturn(
  origin: string,
  host: NativeApiHost,
  buyer: Buyer,
  path: Destination,
): Promise<string> {
  const uuid = await host.crypto?.randomUUID()
  const ref = uuid?.replaceAll('-', '').toLowerCase() ?? ''
  if (!RETURN_REF.test(ref) || !host.secureStorage?.set || !await buyer.current())
    throw new Error('Secure payment could not open. Try again.')
  const record: BrowserReturn = { path, expiresAt: Date.now() + RETURN_LIFETIME }
  await host.secureStorage.set(returnKey(origin, buyer, ref), JSON.stringify(record))
  if (path.startsWith('/checkout/') || path.startsWith('/group/'))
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

export async function acknowledgeNativeBrowserGroup(origin: string, host: NativeApiHost, buyer: Buyer, code: string) {
  const key = checkoutKey(origin, buyer)
  const raw = await host.secureStorage?.get(key)
  if (typeof raw !== 'string')
    return
  const record: BrowserReturn | null = JSON.parse(raw)
  if (record?.path === `/group/${code}` && await buyer.current())
    await host.secureStorage?.set?.(`${key}:seen:group:${code}`, '1')
}

/** Android can restore the original task without delivering the browser callback. */
export function restoreNativeBrowserCheckout(host: NativeCraft, api: Pick<NativeApi, 'origin' | 'bindExistingSession'>): () => void {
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
    if (!record || record.expiresAt <= Date.now())
      return
    const orderId = record.path.match(/^\/checkout\/[\w%.-]+\?receipt=([1-9]\d*)$/)?.[1]
    if (orderId) {
      if (await host.secureStorage?.get(`${key}:seen:${orderId}`) === '1')
        return
      const status = await buyer.send(`/api/payment/${orderId}/native`, 'POST')
      if (status.ok && status.body?.data?.state === 'complete' && await host.secureStorage?.get(key) === raw && await buyer.current() && !disposed)
        await host.navigation.open(record.path)
      return
    }
    const groupCode = record.path.match(/^\/group\/([a-z0-9]{20,40})$/)?.[1]
    if (!groupCode || await host.secureStorage?.get(`${key}:seen:group:${groupCode}`) === '1')
      return
    const status = await buyer.send(`/api/groups/${encodeURIComponent(groupCode)}/split/native`, 'POST')
    if (status.ok && status.body?.data?.state === 'complete' && await host.secureStorage?.get(key) === raw && await buyer.current() && !disposed)
      await host.navigation.open(record.path)
  }
  void restore().catch(() => {})
  return () => { disposed = true }
}
