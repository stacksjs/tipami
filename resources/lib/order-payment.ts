import type { PaymentSetup } from '../../app/Actions/Payment/checkout'
import { refreshCsrfCookie, send } from '../functions/session'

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
const stripeSetupTimeoutMs = 20_000
let stripeRequest: Promise<StripeFactory> | undefined

function loadStripe(): Promise<StripeFactory> {
  if (stripeGlobal.Stripe)
    return Promise.resolve(stripeGlobal.Stripe)

  stripeRequest ??= new Promise<StripeFactory>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://js.stripe.com/v3/'
    const timer = setTimeout(() => finish(new Error('Stripe load timed out')), stripeSetupTimeoutMs)
    function finish(error?: Error) {
      clearTimeout(timer)
      script.onload = null
      script.onerror = null
      if (error || !stripeGlobal.Stripe) {
        script.remove()
        reject(error ?? new Error('Stripe did not initialize'))
        return
      }
      resolve(stripeGlobal.Stripe)
    }
    script.onload = () => finish()
    script.onerror = () => finish(new Error('Stripe could not load'))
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

export interface GroupPayment {
  groupCode: string
  shareUuid: string
}

export function groupCardPath(subject: GroupPayment): string {
  return `/api/groups/${encodeURIComponent(subject.groupCode)}/split/${encodeURIComponent(subject.shareUuid)}/card`
}

export function groupBillUrl(code: string): string {
  const prefix = globalThis.location.pathname.match(/^\/(de|nl)(?:\/|$)/)?.[1]
  return (prefix ? '/' + prefix : '') + '/payment/group?group=' + encodeURIComponent(code)
}

export function takeGroupCode(): string {
  const url = new URL(globalThis.location.href)
  const code = url.searchParams.get('group') ?? ''
  for (const key of PROVIDER_RETURN_KEYS)
    url.searchParams.delete(key)
  if (url.href !== globalThis.location.href)
    globalThis.history.replaceState(globalThis.history.state, '', url.href)
  return /^[a-z0-9]{20,40}$/i.test(code) ? code.toLowerCase() : ''
}

export type PaymentSubject = number | OrderChangePayment | NativeOrderPayment | GroupPayment

export interface NativeOrderPayment {
  nativeToken: string
  nativeAttempt: string
  nativeReturn?: string
}

interface OrderPaymentConfirmation {
  paid: boolean
  processing?: boolean
  sepaDebit?: boolean
  refresh: boolean
  providerError?: string
}

function changePath(change: OrderChangePayment): string {
  return `/api/orders/track/${encodeURIComponent(change.trackingCode)}/adjustments/${encodeURIComponent(change.changeId)}`
}

/**
 * Refresh the CSRF cookie once if a system browser resumes a payment with
 * a stale token, for example after 3-D Secure or relaunch.
 */
async function sendPayment(url: string, body?: unknown): Promise<Response> {
  // Bound only Tipami requests. The buyer may still be authenticating with
  // their bank while Stripe.js is open.
  const post = () => send(url, body, AbortSignal.timeout(20_000))
  const first = await post()
  if (first.status !== 403)
    return first
  await refreshCsrfCookie()
  return await post()
}

// Both setup and confirmation can return group-share state. A response
// must describe at most one active state before it can drive a receipt.
function validPaymentState(data: { configured?: unknown, paid?: unknown, processing?: unknown, canceled?: unknown, ok?: unknown }): boolean {
  if (data.ok !== undefined && data.ok !== true)
    return false
  const states = [data.configured, data.paid, data.processing, data.canceled]
  return states.every(flag => flag === undefined || typeof flag === 'boolean')
    && states.filter(flag => flag === true).length <= 1
}

type BrowserConfirmation = 'provider' | 'transport' | number

export async function loadOrderPayment(subject: PaymentSubject, confirmationStatus?: BrowserConfirmation): Promise<PaymentSetup> {
  const response = typeof subject === 'number'
    ? await sendPayment(`/api/payment/${subject}/intent`)
    : 'nativeToken' in subject
      ? await sendPayment('/api/payment/native/intent', { token: subject.nativeToken, confirmationStatus })
      : 'groupCode' in subject
        ? await sendPayment(groupCardPath(subject), {})
        : await sendPayment(`${changePath(subject)}/pay`)
  const payload = await response.json().catch(() => null) as { data?: PaymentSetup } | null
  const setup = payload?.data
  if (!response.ok || typeof setup?.configured !== 'boolean' || !validPaymentState(setup))
    throw new Error('Order payment is unavailable')
  if (typeof subject === 'number' && setup.configured && (typeof setup.transactionId !== 'string' || !/^pi_[a-z0-9_]+$/i.test(setup.transactionId)))
    throw new Error('Order payment is unavailable')
  if (!setup.configured && !setup.paid && !setup.processing && !(typeof setup.reason === 'string' && setup.reason.trim()))
    throw new Error('Order payment is unavailable')
  return setup
}

function pendingPayment(sepaDebit: unknown): OrderPaymentConfirmation {
  return { paid: false, processing: true, ...(sepaDebit === true ? { sepaDebit: true } : {}), refresh: false }
}

async function readConfirmation(response: Response): Promise<OrderPaymentConfirmation | null> {
  if (!response.ok)
    return null
  const body = await response.json().catch(() => null)
  const data = body?.data
  if (data?.ok !== true || !validPaymentState(data) || data.configured === true || data.canceled === true)
    return null
  if (data.processing === true)
    return pendingPayment(data.sepaDebit)
  if (data.paid === false)
    return null
  return { paid: true, refresh: false }
}

// Both confirmation endpoints retrieve an existing intent. Never repeat
// Stripe.js confirmation or prepare a new payment after losing a response.
async function verifyWebPayment(subject: number | OrderChangePayment, transactionId: string | undefined, retry: boolean): Promise<OrderPaymentConfirmation> {
  const unverified = { paid: false, refresh: true }
  if (typeof subject === 'number' && !transactionId)
    return unverified
  const response = await (typeof subject === 'number'
    ? sendPayment('/api/payment/confirm', { orderId: subject, transactionId })
    : sendPayment(`${changePath(subject)}/confirm`)).catch(() => null)
  if (response?.ok)
    return await readConfirmation(response) ?? unverified
  if (retry && (!response || response.status >= 500))
    return verifyWebPayment(subject, transactionId, false)
  return unverified
}

async function recheckBoundPayment(subject: NativeOrderPayment | GroupPayment, confirmationStatus: BrowserConfirmation = 'provider'): Promise<OrderPaymentConfirmation> {
  // The scoped setup route verifies the original intent and can reconcile a
  // payment accepted before either confirmation response reached the browser.
  const setup = await loadOrderPayment(subject, confirmationStatus).catch(() => null)
  if (setup?.processing === true)
    return pendingPayment(setup.sepaDebit)
  const paid = setup?.paid === true
  return { paid, refresh: !paid }
}

function returnUrl(subject: PaymentSubject): string {
  if (typeof subject !== 'number' && 'groupCode' in subject)
    return new URL(groupBillUrl(subject.groupCode), globalThis.location.origin).href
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
  const confirmation = await verifyWebPayment(change, undefined, true)
  return confirmation?.paid === true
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
  let destroyed = false
  const timer = setTimeout(loadFailed, stripeSetupTimeoutMs)
  function destroy() {
    if (destroyed)
      return
    destroyed = true
    clearTimeout(timer)
    element.destroy()
  }
  function loadFailed() {
    if (destroyed)
      return
    destroy()
    if (isCurrent())
      onLoadError()
  }
  element.on('ready', () => {
    clearTimeout(timer)
    if (!destroyed && isCurrent())
      onReady()
  })
  element.on('loaderror', loadFailed)
  try {
    element.mount(target)
  }
  catch (error) {
    destroy()
    throw error
  }

  return {
    destroy,
    async confirm(): Promise<OrderPaymentConfirmation> {
      const recheck = () => typeof subject !== 'number' && ('nativeToken' in subject || 'groupCode' in subject)
        ? recheckBoundPayment(subject)
        : verifyWebPayment(subject, setup.transactionId, false)
      let result: Awaited<ReturnType<StripeClient['confirmPayment']>>
      try {
        result = await stripe.confirmPayment({ elements, redirect: 'if_required', confirmParams: { return_url: returnUrl(subject) } })
      }
      catch {
        return recheck()
      }
      if (result.error) {
        if (result.error.type === 'api_connection_error' || result.error.type === 'api_error')
          return recheck()
        return { paid: false, providerError: result.error.message, refresh: false }
      }
      if (!result.paymentIntent)
        return recheck()

      if (typeof subject !== 'number' && 'groupCode' in subject)
        return recheckBoundPayment(subject)
      const transactionId = result.paymentIntent.id
      if (typeof subject !== 'number' && 'nativeToken' in subject) {
        const confirmation = await sendPayment('/api/payment/native/confirm', { token: subject.nativeToken, transactionId }).catch(() => null)
        if (!confirmation || confirmation.status >= 500 || confirmation.status === 409 || confirmation.status === 429)
          return recheckBoundPayment(subject, confirmation?.status ?? 'transport')
        if (!confirmation.ok)
          return { paid: false, refresh: true }
        return await readConfirmation(confirmation) ?? recheckBoundPayment(subject, confirmation.status)
      }

      if (typeof subject === 'number' && setup.transactionId !== transactionId)
        return { paid: false, refresh: true }
      return verifyWebPayment(subject, transactionId, true)
    },
  }
}
