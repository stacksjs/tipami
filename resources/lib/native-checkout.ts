import type { CheckoutQuotePricing, OrderRequestLine, PlaceOrderInput, PlacedOrder } from '../../app/Actions/Order/place'
import type { NativeApi, NativeApiHost, NativeResponse } from '../functions/native-api'
import { nativeLanguageOptions, nativeLocalizedPath } from '../functions/native-language'
import { forgetSecureKey, noteSecureKey, SECURE_LIFETIMES } from '../functions/native-secure-keys'
import { summarizeCartLines } from '../../app/Shared/commerce-extensions'
import { acknowledgeNativeBrowserCheckout, acknowledgeNativeGroupPayment, nativeBasketKey, nativePaymentBrowserPath, rememberNativePaymentReturn } from './native-payment-return'
import { readRescueConfirmation, rescueAttemptRejected } from './rescue-reservation'

export interface NativeBasketLine extends Required<OrderRequestLine> {
  key: string
  name: string
  labels: string[]
  unitCents: number
}

export type NativeOrderDraft = Pick<PlaceOrderInput, 'businessSlug' | 'fulfilment' | 'lines' | 'notes'
  | 'deliveryAddressId' | 'deliveryAddressToken' | 'scheduledFor' | 'tableCode' | 'tabId' | 'tabSecret' | 'walletCreditCents' | 'useLoyaltyReward'
  | 'tipCents' | 'storeTipCents' | 'promoCode' | 'giftMessage' | 'giftRecipient' | 'dropoffOption' | 'deliveryInstructions' | 'contactPhone' | 'deliverySpeed' | 'autonomousDelivery' | 'pins' | 'groupCode'>

/** The group order this buyer is part of at one place, and the name their lines carry there. */
export interface NativeGroupMembership {
  code: string
  name: string
}

export interface NativeCheckoutExtras {
  tipCents: number
  storeTip: boolean
  promoCode: string
  giftMessage: string
  /** Who a delivered gift is for. */
  giftRecipient: string
  dropoffOption: 'door' | 'hand'
  deliveryInstructions: string
  contactPhone: string
  priority: boolean
  autonomousDelivery?: boolean
}

export const NO_CHECKOUT_EXTRAS: NativeCheckoutExtras = {
  tipCents: 0,
  storeTip: false,
  promoCode: '',
  giftMessage: '',
  giftRecipient: '',
  dropoffOption: 'door',
  deliveryInstructions: '',
  contactPhone: '',
  priority: false,
  autonomousDelivery: false,
}

/**
 * The extras a native order sends, by the same rules as the web checkout: a
 * courier tip, drop-off and speed only for delivery, priority only for an
 * order wanted now, and the kitchen tip never on a table's bill.
 */
export function checkoutExtraFields(
  fulfilment: NativeOrderDraft['fulfilment'],
  scheduled: boolean,
  extras: NativeCheckoutExtras,
  storeTipCents: number,
): Partial<NativeOrderDraft> {
  const autonomous = fulfilment === 'delivery' && extras.autonomousDelivery === true
  const fields: Partial<NativeOrderDraft> = {
    promoCode: extras.promoCode.trim().toUpperCase(),
    giftMessage: extras.giftMessage.trim(),
    storeTipCents: extras.storeTip && fulfilment !== 'dine_in' ? storeTipCents : 0,
    tipCents: fulfilment === 'delivery' && !autonomous ? Math.max(0, Math.round(extras.tipCents)) : 0,
  }
  if (fulfilment === 'delivery') {
    fields.dropoffOption = extras.dropoffOption === 'hand' ? 'hand' : 'door'
    fields.deliveryInstructions = extras.deliveryInstructions.trim()
    fields.contactPhone = extras.contactPhone.trim()
    fields.giftRecipient = extras.giftRecipient.trim()
    fields.deliverySpeed = extras.priority && !scheduled ? 'priority' : 'standard'
    if (autonomous)
      fields.autonomousDelivery = true
  }
  return fields
}

/** A courier tip as a share of the food, rounded to the cent. */
export function tipForPercent(subtotalCents: number, percent: number): number {
  return Math.round((Math.max(0, subtotalCents) * percent) / 100)
}
export type NativeReceipt = Pick<PlacedOrder, 'orderId' | 'trackingToken' | 'fulfilment' | 'pricing' | 'scheduledFor' | 'timeZone' | 'currency' | 'walletPaymentExpiresAt'>
export type NativePlacement = NativeOrderDraft & { placementKey: string, expectedTotalCents: number }
type NativePayment = { state: 'complete' | 'closed' } | { state: 'payment', path: string }

export function nativeTableCode(input: string, origin: string): string {
  const value = input.trim()
  if (/^[a-f0-9]{32}$/i.test(value))
    return value
  try {
    const url = new URL(value)
    const language = nativeLanguageOptions.find(({ code }) => url.pathname.startsWith(`/${code}/`))
    const pathname = language ? url.pathname.slice(language.code.length + 1) : url.pathname
    const match = url.origin === origin
      ? /^\/t\/([a-f0-9]{32})\/?$/i.exec(pathname)
      : /^tipami:\/\/t\/([a-f0-9]{32})\/?$/i.exec(value)
    return match?.[1] ?? ''
  }
  catch {
    return ''
  }
}

interface Storage {
  basket: NativeBasketLine[]
  placement: NativePlacement | null
  receipt: NativeReceipt | null
  /** Kept beside the basket, so it belongs to the same buyer and place, and is dropped with it once an order is placed. */
  group?: NativeGroupMembership | null
}

// An unsent retry says nothing about a previous submission. Only promise
// that no order was sent when the saved checkout also rules that out.
export function nativePlacementFallback(error: unknown, stored: Storage | null): string {
  if (!stored || stored.placement || stored.receipt)
    return 'native.checkout.recovery_help'
  if (error instanceof Error && 'requestSent' in error && error.requestSent === false)
    return 'native.checkout.not_sent'
  return 'checkout.could_not_place'
}

function data<T>(result: NativeResponse, fallback: string): T {
  if (!result.ok || !result.body?.data)
    throw Object.assign(new Error(result.body?.message || fallback), { code: result.body?.code })
  return result.body.data as T
}

export async function nativePaymentFor(api: Pick<NativeApi, 'send'>, orderId: number): Promise<NativePayment> {
  return data(await api.send(`/api/payment/${orderId}/native`, 'POST'), 'Could not check payment. Try again.')
}

export async function openNativePayment(
  api: Pick<NativeApi, 'origin' | 'send'> & { current: () => Promise<boolean> },
  browser: { open: (url: string, options: { mode: 'auth', callbackScheme: string }) => Promise<{ cancelled: boolean, error?: string }> } | undefined,
  orderId: number,
  language = 'en',
  prepareBrowserReturn?: (path: `/${string}`) => Promise<`/${string}`>,
): Promise<NativePayment> {
  const payment = await nativePaymentFor(api, orderId)
  if (payment.state !== 'payment')
    return payment
  if (!browser || !/^\/payment\/native#[\w-]+\.[\w-]{43}$/.test(payment.path))
    throw new Error('Secure payment could not open on this device.')
  const path = payment.path as `/${string}`
  const browserPath = prepareBrowserReturn ? await prepareBrowserReturn(path) : path
  if (!await api.current())
    throw new Error('Your session changed. Open checkout again.')
  const result = await browser.open(api.origin + nativeLocalizedPath(browserPath, language), {
    mode: 'auth', callbackScheme: 'tipami',
  }).catch(() => ({ error: true }))
  if (!await api.current())
    throw new Error('Your session changed. Open checkout again.')
  const receipt = await nativePaymentFor(api, orderId)
  if (result.error && receipt.state === 'payment')
    throw new Error('Secure payment could not open. Try again.')
  return receipt
}

export interface NativePaymentSheetBridge {
  presentPaymentSheet?: (opts: Record<string, unknown>) => Promise<{ status?: string } | null | undefined>
}

/**
 * Prefer Craft's native PaymentSheet when available, but always verify the
 * buyer session and fall back seamlessly to the hosted browser checkout if the
 * native sheet bridge throws or reports an unavailable/failed presentation.
 */
export async function payNativeOrder(
  api: Pick<NativeApi, 'origin' | 'send'> & { current: () => Promise<boolean> },
  host: {
    payments?: NativePaymentSheetBridge
    browser?: { open: (url: string, options: { mode: 'auth', callbackScheme: string }) => Promise<{ cancelled: boolean, error?: string }> }
  },
  orderId: number,
  language = 'en',
  prepareBrowserReturn?: (path: `/${string}`) => Promise<`/${string}`>,
): Promise<NativePayment> {
  if (typeof host.payments?.presentPaymentSheet === 'function') {
    const sheetRes = await api.send(`/api/orders/${orderId}/native-sheet`, 'POST').catch(() => null)
    const sheetData = sheetRes?.ok ? (sheetRes.body?.data as Record<string, unknown> | undefined) : undefined
    if (sheetData?.clientSecret) {
      if (!await api.current())
        throw new Error('Your session changed. Open checkout again.')
      const presented = await host.payments.presentPaymentSheet(sheetData).catch(() => null)
      if (!await api.current())
        throw new Error('Your session changed. Open checkout again.')
      if (presented?.status === 'completed' || presented?.status === 'cancelled')
        return await nativePaymentFor(api, orderId)
    }
  }

  return await openNativePayment(api, host.browser, orderId, language, prepareBrowserReturn)
}

export const TRACKING_HANDOFF_TIMEOUT_MS = 10_000
const PLACEMENT_LOOKUP_WINDOW_MS = 10_000
const PLACEMENT_COMMIT_GRACE_MS = 6_000

export type ReceiptTrackingResult
  = | { ok: true, path: string }
    | { ok: false, reason: 'stale' | 'session_changed' | 'missing_token' | 'timeout' | 'receipt_visible' | 'navigation_failed', cause?: unknown }

const DEADLINE_SENTINEL = Symbol('tracking-handoff-timeout')

async function settleBeforeDeadline<T>(work: () => T | Promise<T>, timeoutMs: number): Promise<T | typeof DEADLINE_SENTINEL> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<typeof DEADLINE_SENTINEL>((resolve) => {
        timer = setTimeout(() => resolve(DEADLINE_SENTINEL), Math.max(1, timeoutMs))
      }),
    ])
  }
  finally {
    if (timer !== undefined)
      clearTimeout(timer)
  }
}

/**
 * Open the native tracking screen for a placed checkout receipt.
 *
 * Bounds both the buyer-session check and the native navigation call so a
 * stalled bridge never leaves the receipt button spinning indefinitely, and
 * surfaces an actionable error when the transition fails or the session changed.
 */
export async function openReceiptTracking(options: {
  order: Pick<NativeReceipt, 'orderId' | 'trackingToken'>
  currentSession: () => Promise<boolean>
  isCurrentOrder: () => boolean
  onDisappear: (callback: () => void) => () => void
  open: (path: string) => unknown | Promise<unknown>
  timeoutMs?: number
}): Promise<ReceiptTrackingResult> {
  const token = String(options.order.trackingToken ?? '').trim()
  if (!token)
    return { ok: false, reason: 'missing_token' }

  const timeoutMs = options.timeoutMs ?? TRACKING_HANDOFF_TIMEOUT_MS
  let sessionValid: boolean | typeof DEADLINE_SENTINEL
  try {
    sessionValid = await settleBeforeDeadline(() => options.currentSession(), timeoutMs)
  }
  catch (cause) {
    return options.isCurrentOrder()
      ? { ok: false, reason: 'navigation_failed', cause }
      : { ok: false, reason: 'stale' }
  }

  if (!options.isCurrentOrder())
    return { ok: false, reason: 'stale' }
  if (sessionValid === DEADLINE_SENTINEL)
    return { ok: false, reason: 'timeout' }
  if (!sessionValid)
    return { ok: false, reason: 'session_changed' }

  const path = `/track?code=${encodeURIComponent(token)}&checkout=1`
  // A native open can return before the screen changes. Subscribe first so a
  // synchronous transition counts, and share one deadline with the bridge call.
  let stop: (() => void) | undefined
  let acknowledged = false
  try {
    let confirmDeparture!: () => void
    const departed = new Promise<void>((resolve) => { confirmDeparture = resolve })
    stop = options.onDisappear(confirmDeparture)
    const result = await settleBeforeDeadline<ReceiptTrackingResult>(async () => {
      const outcome = await options.open(path)
      if (outcome && typeof outcome === 'object' && 'error' in outcome && typeof outcome.error === 'string' && outcome.error.trim())
        return { ok: false, reason: 'navigation_failed', cause: new Error(outcome.error) }

      acknowledged = true
      await departed
      return { ok: true, path }
    }, timeoutMs)
    return result === DEADLINE_SENTINEL
      ? { ok: false, reason: acknowledged ? 'receipt_visible' : 'timeout' }
      : result
  }
  catch (cause) {
    return { ok: false, reason: 'navigation_failed', cause }
  }
  finally {
    stop?.()
  }
}

export function nativeCheckout(api: Pick<NativeApi, 'origin' | 'bindSession'>, host: NativeApiHost, slug: string) {
  let bound: ReturnType<NativeApi['bindSession']> | undefined
  const session = () => (bound ??= api.bindSession().catch((error) => {
    bound = undefined
    throw error
  }))
  const buyer = async () => {
    const owner = await session()
    if (!await owner.current())
      throw new Error('Your session changed. Open checkout again.')
    return owner
  }
  const send: NativeApi['send'] = async (path, method, body, extraHeaders) => (await session()).send(path, method, body, extraHeaders)
  const current = async () => (await session()).current()
  const key = async () => nativeBasketKey(api.origin, await buyer(), slug)
  // One key per checkout, naming the order whose tracking was opened. An
  // earlier build kept one key per order (`:tracked:<id>`), which only grew.
  const trackedKey = (checkoutKey: string) => `${checkoutKey}:tracked`
  const legacyTrackedKey = (checkoutKey: string, orderId: number) => `${checkoutKey}:tracked:${orderId}`
  const storage = host.secureStorage
  const read = async (): Promise<Storage> => {
    const checkoutKey = await key()
    const raw = await storage?.get(checkoutKey)
    if (typeof raw !== 'string')
      return { basket: [], placement: null, receipt: null }
    const saved = JSON.parse(raw) as Storage
    if (saved.receipt && (await storage?.get(trackedKey(checkoutKey)) === String(saved.receipt.orderId)
      || await storage?.get(legacyTrackedKey(checkoutKey, saved.receipt.orderId)) === '1'))
      return { ...saved, receipt: null }
    return saved
  }
  const write = async (checkout: Storage): Promise<void> => {
    if (!storage?.set)
      throw new Error('This device could not save checkout. Try again before placing an order.')
    const checkoutKey = await key()
    await storage.set(checkoutKey, JSON.stringify(checkout))
    await noteSecureKey(host, checkoutKey, SECURE_LIFETIMES.basket)
  }
  let basketOrGroupWrite = Promise.resolve()
  const updateBasketOrGroup = (update: (stored: Storage) => Storage) => {
    const updated = basketOrGroupWrite.then(async () => write(update(await read())))
    basketOrGroupWrite = updated.catch(() => {})
    return updated
  }

  async function syncCartIndex(basket: NativeBasketLine[]): Promise<void> {
    try {
      const owner = await buyer()
      const indexKey = `tipami.carts.index:${api.origin}:${owner.scope}`
      const raw = await storage?.get?.(indexKey)
      const list: Array<{ slug: string, savedAt: number, itemCount: number, subtotalCents: number, lineSummary?: string }> = typeof raw === 'string' ? JSON.parse(raw) : []
      const itemCount = basket.reduce((sum, l) => sum + Math.max(0, Number(l.quantity || 0)), 0)
      const subtotalCents = basket.reduce((sum, l) => sum + Math.max(0, Number(l.unitCents || 0)) * Math.max(0, Number(l.quantity || 0)), 0)
      const lineSummary = summarizeCartLines(basket)
      const filtered = Array.isArray(list) ? list.filter(item => item.slug !== slug) : []
      if (itemCount > 0)
        filtered.unshift({ slug, savedAt: Date.now(), itemCount, subtotalCents, lineSummary })
      await storage?.set?.(indexKey, JSON.stringify(filtered.slice(0, 20)))
      await noteSecureKey(host, indexKey, SECURE_LIFETIMES.basket)
    }
    catch {}
  }

  async function saveBasket(basket: NativeBasketLine[]): Promise<void> {
    await updateBasketOrGroup((stored) => {
      if (stored.placement)
        throw new Error('Check your submitted order before changing the basket.')
      return { ...stored, basket }
    })
    await syncCartIndex(basket)
  }

  /** Remember the group this buyer joined here, or forget it with null. */
  async function saveGroup(group: NativeGroupMembership | null): Promise<void> {
    await updateBasketOrGroup(stored => ({ ...stored, group }))
  }

  /** An old invitation must not empty a newer basket at the same restaurant. */
  async function completeGroup(code: string) {
    let cleared = false
    await updateBasketOrGroup((stored) => {
      if (stored.group?.code !== code || stored.placement)
        return stored
      cleared = true
      return { ...stored, basket: [], group: null }
    })
    if (cleared)
      await syncCartIndex([])
  }

  async function quote(draft: NativeOrderDraft): Promise<CheckoutQuotePricing> {
    return data(await send('/api/orders/quote', 'POST', draft), 'Could not review this order.')
  }

  async function reserveRescueBag(bagId: number) {
    const owner = await buyer()
    if (!storage?.setIfAbsent || !storage.delete)
      throw new Error('This device could not save the rescue reservation attempt.')
    const slot = `tipami.rescue:${api.origin}:${owner.scope}:${bagId}`
    let attemptKey = await storage.get(slot)
    if (!attemptKey) {
      const fresh = await host.crypto?.randomUUID()
      if (fresh)
        attemptKey = await storage.setIfAbsent(slot, fresh) ? fresh : await storage.get(slot)
      await noteSecureKey(host, slot, SECURE_LIFETIMES.rescueAttempt)
    }
    if (typeof attemptKey !== 'string' || !attemptKey)
      throw new Error('This device could not save the rescue reservation attempt.')

    const response = await owner.send(`/api/surplus/${bagId}/reserve`, 'POST', { quantity: 1, attemptKey })
    const confirmation = response.ok ? readRescueConfirmation(response.body) : null
    const rejected = rescueAttemptRejected(response.status)
    if ((confirmation || rejected) && await storage.get(slot) === attemptKey)
      await forgetSecureKey(host, slot)
    if (!confirmation && !rejected)
      throw new Error('The rescue reservation could not be confirmed.')
    return { confirmation, message: typeof response.body?.message === 'string' ? response.body.message : '' }
  }

  async function place(draft?: NativeOrderDraft, expectedTotalCents?: number): Promise<NativeReceipt> {
    const session = await buyer()
    const stored = await read()
    const readAttempt = (key: string) => session.send(`/api/orders/attempts/${key}`)
    async function saveReceipt(receipt: NativeReceipt): Promise<NativeReceipt> {
      await write({ basket: [], placement: null, receipt })
      await syncCartIndex([])
      return receipt
    }

    let placement = stored.placement
    if (placement) {
      const recovered = await readAttempt(placement.placementKey)
      if (recovered.status !== 404)
        return await saveReceipt(data<NativeReceipt>(recovered, 'Could not check your submitted order.'))
    }
    else {
      if (!draft || expectedTotalCents === undefined)
        throw new Error('Review your order before placing it.')
      const placementKey = await host.crypto?.randomUUID()
      if (!placementKey)
        throw new Error('This device could not start a secure checkout.')
      placement = { ...draft, expectedTotalCents, placementKey }
      await write({ ...stored, placement })
    }

    const key = placement.placementKey
    let result: NativeResponse | undefined
    let receipt: NativeReceipt
    try {
      result = await session.send('/api/orders', 'POST', placement)
      if (result.status === 422 || (result.status === 409 && result.body?.code === 'kitchen_paused'))
        await write({ ...stored, placement: null })
      receipt = data<NativeReceipt>(result, 'Could not check whether your order was placed. Try again.')
    }
    catch (error) {
      // Guest security failed before the order POST. Only this new attempt
      // is known to be unsent. A previous submission may still be committing.
      if (error instanceof Error && 'requestSent' in error && error.requestSent === false) {
        if (!stored.placement)
          await write(stored)
        throw error
      }
      if (result && !result.ok && result.status !== 408 && result.status < 500)
        throw error

      const started = Date.now()
      const recovered = await settleBeforeDeadline(async () => {
        const first = await readAttempt(key)
        if (first.status !== 404)
          return first
        // The original request may still be committing after the client times out.
        await new Promise<void>(resolve => setTimeout(resolve, Math.max(0, PLACEMENT_COMMIT_GRACE_MS - (Date.now() - started))))
        return Date.now() - started < PLACEMENT_LOOKUP_WINDOW_MS ? readAttempt(key) : first
      }, PLACEMENT_LOOKUP_WINDOW_MS).catch(() => null)
      if (!recovered || recovered === DEADLINE_SENTINEL || !recovered.ok || !recovered.body?.data)
        throw error
      receipt = data<NativeReceipt>(recovered, 'Could not check your submitted order.')
    }
    return await saveReceipt(receipt)
  }

  async function acknowledgeTrackedReceipt(trackingToken: string): Promise<void> {
    const { receipt } = await read()
    if (receipt?.trackingToken !== trackingToken || !storage?.set)
      return
    // A newer receipt can arrive before this write settles. Mark only the
    // order whose tracking screen was loaded: a newer one is not named here.
    const checkoutKey = await key()
    await storage.set(trackedKey(checkoutKey), String(receipt.orderId))
    await noteSecureKey(host, trackedKey(checkoutKey), SECURE_LIFETIMES.basket)
    if (typeof await storage.get(legacyTrackedKey(checkoutKey, receipt.orderId)) === 'string')
      await forgetSecureKey(host, legacyTrackedKey(checkoutKey, receipt.orderId))
  }

  async function paymentBrowserPath(path: `/${string}`, orderId: number): Promise<`/${string}`> {
    const owner = await buyer()
    const ref = await rememberNativePaymentReturn(api.origin, host, owner, `/checkout/${encodeURIComponent(slug)}?receipt=${orderId}`)
    return nativePaymentBrowserPath(path, ref)
  }

  async function groupPaymentBrowserPath(path: `/${string}`, code: string, shareUuid: string) {
    if (!/^\/payment\/native#[\w-]+\.[\w-]{43}$/.test(path) || !/^[a-z0-9]{20,40}$/.test(code))
      throw new Error('Invalid group payment link.')
    const ref = await rememberNativePaymentReturn(api.origin, host, await buyer(), `/places/${encodeURIComponent(slug)}?group=${code}`, shareUuid)
    return nativePaymentBrowserPath(path, ref)
  }

  async function acknowledgeGroupPayment(code: string, uuid: string) {
    await acknowledgeNativeGroupPayment(api.origin, host, await buyer(), code, uuid)
  }

  async function acknowledgeBrowserPayment(orderId: number): Promise<void> {
    await acknowledgeNativeBrowserCheckout(api.origin, host, await buyer(), orderId)
  }

  return { origin: api.origin, send, current, read, saveBasket, saveGroup, completeGroup, quote, reserveRescueBag, place, acknowledgeTrackedReceipt, paymentBrowserPath, groupPaymentBrowserPath, acknowledgeGroupPayment, acknowledgeBrowserPayment }
}
