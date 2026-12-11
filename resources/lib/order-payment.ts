import type { PaymentSetup } from '../../app/Actions/Payment/checkout'
import { csrfToken, send } from '../functions/session'

type StripeElement = {
  on: (event: 'ready' | 'loaderror', listener: () => void) => void
  mount: (target: HTMLElement) => void
  destroy: () => void
}
type StripeElements = { create: (type: 'payment', options?: { paymentMethodOrder?: string[] }) => StripeElement }
type StripeClient = {
  elements: (options: { clientSecret: string, appearance: { theme: 'night' | 'stripe' } }) => StripeElements
  confirmPayment: (options: { elements: StripeElements, redirect: 'if_required', confirmParams: { return_url: string } }) => Promise<{
    error?: { type?: string, message?: string }
    paymentIntent?: { id: string }
  }>
}
type StripeFactory = (publishableKey: string) => StripeClient

const stripeGlobal = globalThis as typeof globalThis & { Stripe?: StripeFactory }
let stripeRequest: Promise<StripeFactory> | undefined

function loadStripe(): Promise<StripeFactory> {
  if (stripeGlobal.Stripe)
    return Promise.resolve(stripeGlobal.Stripe)

  stripeRequest ??= new Promise<StripeFactory>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://js.stripe.com/v3/'
    script.onload = () => stripeGlobal.Stripe ? resolve(stripeGlobal.Stripe) : reject(new Error('Stripe did not initialize'))
    script.onerror = () => reject(new Error('Stripe could not load'))
    document.head.append(script)
  }).catch((error) => {
    stripeRequest = undefined
    throw error
  })
  return stripeRequest
}

/**
 * A change to an order that is paid for on its own.
 *
 * A larger tip on an order already paid is a second, smaller charge, and it is
 * taken with the same form as the first. It is named by the order's tracking
 * code and the change's id, since the buyer is on the tracking page and the
 * code is what that page knows the order by.
 */
export interface OrderChangePayment {
  trackingCode: string
  changeId: string
}

/** What a payment form is for: an order, by its id, or a change to one. */
export type PaymentSubject = number | OrderChangePayment | NativeOrderPayment

export interface NativeOrderPayment {
  nativeToken: string
  nativeAttempt: string
  nativeReturn?: string
}

interface OrderPaymentConfirmation {
  paid: boolean
  processing?: boolean
  refresh: boolean
  providerError?: string
}

function changePath(change: OrderChangePayment): string {
  return `/api/orders/track/${encodeURIComponent(change.trackingCode)}/adjustments/${encodeURIComponent(change.changeId)}`
}

async function ensureCsrfCookie(): Promise<void> {
  await fetch('/api/csrf', { credentials: 'same-origin', cache: 'no-store' }).catch(() => null)
}

/**
 * Send a payment POST, bootstrapping or refreshing the CSRF cookie once when
 * an isolated system browser (such as iOS ASWebAuthenticationSession after
 * 3-D Secure or relaunch) lacks or holds a stale `X-CSRF-Token` cookie.
 */
async function sendPayment(url: string, body?: unknown): Promise<Response> {
  if (!csrfToken())
    await ensureCsrfCookie()
  const first = await send(url, body)
  if (first.status !== 403)
    return first
  await ensureCsrfCookie()
  return await send(url, body)
}

export async function loadOrderPayment(subject: PaymentSubject): Promise<PaymentSetup> {
  const response = typeof subject === 'number'
    ? await sendPayment(`/api/payment/${subject}/intent`)
    : 'nativeToken' in subject
      ? await sendPayment('/api/payment/native/intent', { token: subject.nativeToken })
      : await sendPayment(`${changePath(subject)}/pay`)
  const payload = await response.json().catch(() => null) as { data?: PaymentSetup } | null
  if (!response.ok || !payload?.data)
    throw new Error('Order payment is unavailable')
  return payload.data
}

async function recheckNativePayment(subject: NativeOrderPayment): Promise<OrderPaymentConfirmation> {
  // The scoped setup route verifies the original intent and can reconcile a
  // payment accepted before either confirmation response reached the browser.
  const setup = await loadOrderPayment(subject).catch(() => null)
  const paid = setup?.paid === true
  const processing = setup?.processing === true
  return { paid, ...(processing ? { processing: true } : {}), refresh: !paid && !processing }
}

function returnUrl(subject: PaymentSubject): string {
  const match = globalThis.location.pathname.match(/^\/(de|nl)(?:\/|$)/)
  const prefix = match ? `/${match[1]}` : ''
  // A change comes back to the page it was made on, which is the tracking page.
  const path = typeof subject === 'number'
    ? `/orders?pay=${subject}`
    : 'nativeToken' in subject
      ? `/payment/native?attempt=${encodeURIComponent(subject.nativeAttempt)}`
      : `/track?code=${encodeURIComponent(subject.trackingCode)}&change=${encodeURIComponent(subject.changeId)}`
  return new URL(prefix + path, globalThis.location.origin).href
}

const PROVIDER_RETURN_KEYS = ['payment_intent', 'payment_intent_client_secret', 'redirect_status']
const NATIVE_GRANT = /^[\w-]{1,468}\.[\w-]{43}$/
const NATIVE_ATTEMPT = /^[\da-f]{32}$/
const NATIVE_ATTEMPTS_KEY = 'tipami.native-payment-attempts'
const NATIVE_ATTEMPT_LIFETIME = 30 * 60_000

type StoredAttempt = { token: string, expiresAt: number, returnRef?: string }

function readNativeAttempts(): Record<string, StoredAttempt> {
  try {
    const attempts = JSON.parse(globalThis.sessionStorage.getItem(NATIVE_ATTEMPTS_KEY) ?? '{}')
    return Object.fromEntries(Object.entries<StoredAttempt>(attempts).filter(([key, attempt]) =>
      NATIVE_ATTEMPT.test(key) && attempt?.expiresAt > Date.now() && NATIVE_GRANT.test(attempt.token)))
  }
  catch {
    return {}
  }
}

export function takeNativePayment(): NativeOrderPayment | null {
  const url = new URL(globalThis.location.href)
  const token = url.hash.slice(1)
  const returnRef = url.searchParams.get('return') ?? ''
  let attempt = url.searchParams.get('attempt') ?? ''
  const starting = NATIVE_GRANT.test(token)
  if (starting) {
    // Only an opaque lookup key goes into browser history and Stripe's return URL.
    attempt = crypto.randomUUID().replaceAll('-', '')
    url.searchParams.set('attempt', attempt)
  }
  else if (token || !NATIVE_ATTEMPT.test(attempt)) {
    attempt = ''
    url.searchParams.delete('attempt')
  }
  url.hash = ''
  url.searchParams.delete('return')
  for (const key of PROVIDER_RETURN_KEYS)
    url.searchParams.delete(key)
  if (url.href !== globalThis.location.href)
    globalThis.history.replaceState(globalThis.history.state, '', url)

  if (!attempt)
    return null
  const attempts = readNativeAttempts()
  if (starting) {
    attempts[attempt] = {
      token,
      expiresAt: Date.now() + NATIVE_ATTEMPT_LIFETIME,
      ...(NATIVE_ATTEMPT.test(returnRef) ? { returnRef } : {}),
    }
    try {
      globalThis.sessionStorage.setItem(NATIVE_ATTEMPTS_KEY, JSON.stringify(attempts))
    }
    catch {
      // The open page can still use its own grant when browser storage is unavailable.
    }
  }
  const saved = attempts[attempt]
  if (!saved)
    return null
  return {
    nativeToken: saved.token,
    nativeAttempt: attempt,
    ...(saved.returnRef && NATIVE_ATTEMPT.test(saved.returnRef) ? { nativeReturn: saved.returnRef } : {}),
  }
}

export function nativePaymentReturnLink(ref?: string): string {
  const callback = 'tipami://payment-return'
  return ref && NATIVE_ATTEMPT.test(ref) ? `${callback}?ref=${ref}` : callback
}

/** Recover the change a provider redirect was paying for, and leave the address bar as it was. */
export function takeChangeReturn(): string | null {
  const url = new URL(globalThis.location.href)
  const changeId = url.searchParams.get('change')
  if (!changeId)
    return null

  for (const key of ['change', ...PROVIDER_RETURN_KEYS])
    url.searchParams.delete(key)
  globalThis.history.replaceState(globalThis.history.state, '', url)
  return /^[\w-]{1,64}$/.test(changeId) ? changeId : null
}

/**
 * Ask the server whether a change's charge went through.
 *
 * The page saying so is not evidence: the server reads the charge back from
 * the provider before it changes anything.
 */
export async function confirmOrderChange(change: OrderChangePayment): Promise<boolean> {
  return (await sendPayment(`${changePath(change)}/confirm`)).ok
}

/** Recover the owner’s order from history after a provider redirect. */
export function takePaymentReturn(): number | null {
  const url = new URL(globalThis.location.href)
  const orderId = Number(url.searchParams.get('pay'))
  if (!url.searchParams.has('pay'))
    return null

  for (const key of ['pay', ...PROVIDER_RETURN_KEYS])
    url.searchParams.delete(key)
  globalThis.history.replaceState(globalThis.history.state, '', url)
  return Number.isSafeInteger(orderId) && orderId > 0 ? orderId : null
}

export async function mountOrderPayment(
  subject: PaymentSubject,
  setup: PaymentSetup,
  target: HTMLElement,
  isCurrent: () => boolean,
  onReady: () => void,
  onLoadError: () => void,
) {
  if (!setup.clientSecret)
    throw new Error('Order payment has no client secret')
  const createStripe = await loadStripe()
  if (!target.isConnected || !isCurrent())
    return null

  const stripe = createStripe(setup.publishableKey)
  const elements = stripe.elements({
    clientSecret: setup.clientSecret,
    appearance: { theme: globalThis.matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'stripe' },
  })
  const element = elements.create('payment', {
    paymentMethodOrder: setup.paymentPreference === 'wallet'
      ? ['apple_pay', 'google_pay', 'card']
      : ['card', 'apple_pay', 'google_pay'],
  })
  element.on('ready', () => { if (isCurrent()) onReady() })
  element.on('loaderror', () => { if (isCurrent()) onLoadError() })
  try {
    element.mount(target)
  }
  catch (error) {
    element.destroy()
    throw error
  }

  return {
    destroy: () => element.destroy(),
    async confirm(): Promise<OrderPaymentConfirmation> {
      const native = typeof subject !== 'number' && 'nativeToken' in subject ? subject : null
      let result: Awaited<ReturnType<StripeClient['confirmPayment']>>
      try {
        result = await stripe.confirmPayment({ elements, redirect: 'if_required', confirmParams: { return_url: returnUrl(subject) } })
      }
      catch (error) {
        if (native)
          return recheckNativePayment(native)
        throw error
      }
      if (result.error) {
        if (native && (result.error.type === 'api_connection_error' || result.error.type === 'api_error'))
          return recheckNativePayment(native)
        return { paid: false, providerError: result.error.message, refresh: false }
      }
      if (!result.paymentIntent)
        return native ? recheckNativePayment(native) : { paid: false, refresh: true }

      const transactionId = result.paymentIntent.id
      if (typeof subject !== 'number' && 'nativeToken' in subject) {
        const confirmation = await sendPayment('/api/payment/native/confirm', { token: subject.nativeToken, transactionId }).catch(() => null)
        if (!confirmation || confirmation.status >= 500 || confirmation.status === 409 || confirmation.status === 429)
          return recheckNativePayment(subject)
        const body = confirmation.ok ? await confirmation.json().catch(() => null) : null
        const processing = body?.data?.processing === true
        return {
          paid: confirmation.ok && !processing,
          ...(processing ? { processing: true } : {}),
          refresh: !confirmation.ok,
        }
      }

      if (typeof subject === 'number') {
        const confirmation = await sendPayment('/api/payment/confirm', { transactionId })
        const body = confirmation.ok ? await confirmation.json().catch(() => null) : null
        const processing = body?.data?.processing === true
        return {
          paid: confirmation.ok && !processing,
          ...(processing ? { processing: true } : {}),
          refresh: !confirmation.ok,
        }
      }

      const paid = await confirmOrderChange(subject)
      return { paid, refresh: !paid }
    },
  }
}
