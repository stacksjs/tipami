import type { CheckoutAttemptView } from '../../app/Actions/Order/checkout-attempt'
import type { CheckoutQuotePricing, OrderRequestLine, PlaceOrderInput, PlacedOrder } from '../../app/Actions/Order/place'
import type { NativeApi, NativeApiHost, NativeResponse } from '../functions/native-api'
import { nativeLanguageOptions, nativeLocalizedPath } from '../functions/native-language'
import { forgetSecureKey, noteSecureKey, SECURE_LIFETIMES } from '../functions/native-secure-keys'
import { summarizeCartLines } from '../../app/Shared/commerce-extensions'
import type { CraftCardScanner } from './native-card-scanner'
import { probeNativeCardScanner } from './native-card-scanner'
import { forgetNativeBrowserCheckout, nativePaymentBrowserPath, rememberNativePaymentReturn } from './native-payment-return'
import { nativeBuyerKeys, readNativeCartIndex, writeNativeCartIndex } from './buyer-storage'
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
  zeroTipWhenMatched = true,
): Partial<NativeOrderDraft> {
  const autonomous = fulfilment === 'delivery' && extras.autonomousDelivery === true
  const fields: Partial<NativeOrderDraft> = {
    promoCode: extras.promoCode.trim().toUpperCase(),
    giftMessage: extras.giftMessage.trim(),
    storeTipCents: extras.storeTip && fulfilment !== 'dine_in' ? storeTipCents : 0,
    tipCents: fulfilment === 'delivery' && (!autonomous || !zeroTipWhenMatched) ? Math.max(0, Math.round(extras.tipCents)) : 0,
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
export type NativePayment = { state: 'complete' | 'closed' } | { state: 'payment', path?: string }

/**
 * A placed checkout this device still shows: the key to ask the server
 * about it (`GET /api/checkout/attempts/{key}`), and which order it became.
 * Where it stands is never kept here; the server answers that.
 */
export interface NativeAttempt {
  placementKey: string
  orderId: number
  trackingToken: string
}

/**
 * A placed order and where its checkout stands, as the server's attempt
 * says. `state` is null when the order is known but its state could not be
 * read just now.
 */
export interface NativeAttemptStatus {
  receipt: NativeReceipt
  state: CheckoutAttemptView['state'] | null
}

/** The three payment states the receipt card shows, from the attempt's state. */
export function attemptPayment(state: CheckoutAttemptView['state']): NativePayment['state'] {
  return state === 'succeeded' ? 'complete' : state === 'cancelled' ? 'closed' : 'payment'
}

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
  currency?: string
  basket: NativeBasketLine[]
  /** Dishes left out by the server when rebuilding this buyer’s last order. */
  reorderUnavailable?: string[]
  /**
   * Sent, and not yet confirmed by the server: posted again unchanged, with
   * the same key, only when the server says it never received it.
   */
  placement: NativePlacement | null
  /** Placed, until its tracking is opened. */
  attempt: NativeAttempt | null
  /** Kept beside the basket, so it belongs to the same buyer and place, and is dropped with it once an order is placed. */
  group?: NativeGroupMembership | null
}

// An unsent retry says nothing about a previous submission. Only promise
// that no order was sent when the saved checkout also rules that out.
export function nativePlacementFallback(error: unknown, stored: Storage | null): string {
  if (!stored || stored.placement || stored.attempt)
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

/**
 * How a payment screen asks where the order's payment stands once the
 * browser or payment sheet hands back. Checkout reads its attempt; with no
 * reader the payment hand-off answers.
 */
type PaymentApi = Pick<NativeApi, 'origin' | 'send'> & { current: () => Promise<boolean>, status?: () => Promise<NativePayment> }

function recheck(api: PaymentApi, orderId: number): Promise<NativePayment> {
  return api.status ? api.status() : nativePaymentFor(api, orderId)
}

export async function openNativePayment(
  api: PaymentApi,
  browser: { open: (url: string, options: { mode: 'auth', callbackScheme: string }) => Promise<{ cancelled: boolean, error?: string }> } | undefined,
  orderId: number,
  language = 'en',
  prepareBrowserReturn?: (path: `/${string}`) => Promise<`/${string}`>,
): Promise<NativePayment> {
  const payment = await nativePaymentFor(api, orderId)
  if (payment.state !== 'payment')
    return payment
  if (!browser || !payment.path || !/^\/payment\/native#[\w-]+\.[\w-]{43}$/.test(payment.path))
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
  const receipt = await recheck(api, orderId)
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
  api: PaymentApi,
  host: {
    payments?: NativePaymentSheetBridge
    cardScanner?: CraftCardScanner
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
      const scannerSupport = host.cardScanner
        ? await probeNativeCardScanner({ cardScanner: host.cardScanner })
        : null
      if (!await api.current())
        throw new Error('Your session changed. Open checkout again.')
      const sheetOptions: Record<string, unknown> = scannerSupport?.supported
        ? {
            ...sheetData,
            cardScanner: {
              supported: true,
              fields: scannerSupport.fields,
              supportsBackSideCvc: scannerSupport.supportsBackSideCvc,
            },
          }
        : sheetData
      const presented = await host.payments.presentPaymentSheet(sheetOptions).catch(() => null)
      if (!await api.current())
        throw new Error('Your session changed. Open checkout again.')
      if (presented?.status === 'completed' || presented?.status === 'cancelled')
        return await recheck(api, orderId)
    }
  }

  return await openNativePayment(api, host.browser, orderId, language, prepareBrowserReturn)
}

export const TRACKING_HANDOFF_TIMEOUT_MS = 10_000
/** How long a lost submission is looked for before the buyer is asked to check again. */
const PLACEMENT_LOOKUP_WINDOW_MS = 10_000
/** A request can still be on its way after the reply was lost: one more look after this. */
const PLACEMENT_ARRIVAL_GRACE_MS = 3_000
const PLACEMENT_POLL_MS = 1_500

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

// Place, Checkout and Carts can hold separate handles for the same buyer.
// Serialize the read/check/write sequence, without locking during a network call.
const basketWrites = new Map<string, Promise<void>>()

async function basketMutation<T>(key: string, change: () => Promise<T>): Promise<T> {
  const previous = basketWrites.get(key) ?? Promise.resolve()
  const result = previous.then(change)
  const settled = result.then(() => {}, () => {})
  basketWrites.set(key, settled)
  try {
    return await result
  }
  finally {
    if (basketWrites.get(key) === settled)
      basketWrites.delete(key)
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
  const key = async () => nativeBuyerKeys(api.origin, await buyer()).checkout(slug)
  const storage = host.secureStorage
  const read = async (): Promise<Storage> => {
    const raw = await storage?.get(await key())
    if (typeof raw !== 'string')
      return { basket: [], placement: null, attempt: null }
    // A build before checkout attempts kept a receipt here instead. It has no
    // key to ask about, so it is let go: the order stays under Orders.
    const saved = JSON.parse(raw) as Partial<Storage>
    return {
      ...(typeof saved.currency === 'string' ? { currency: saved.currency } : {}),
      basket: Array.isArray(saved.basket) ? saved.basket : [],
      ...(Array.isArray(saved.reorderUnavailable) ? { reorderUnavailable: saved.reorderUnavailable.filter(name => typeof name === 'string' && name.trim()) } : {}),
      placement: saved.placement ?? null,
      attempt: saved.attempt ?? null,
      ...(saved.group !== undefined ? { group: saved.group } : {}),
    }
  }
  const write = async (checkout: Storage): Promise<void> => {
    if (!storage?.set)
      throw new Error('This device could not save checkout. Try again before placing an order.')
    const checkoutKey = await key()
    if (await storage.set(checkoutKey, JSON.stringify(checkout)) === false)
      throw new Error('This device could not save checkout. Try again before placing an order.')
    await noteSecureKey(host, checkoutKey, SECURE_LIFETIMES.basket)
  }
  async function update(change: (stored: Storage) => Storage) {
    await basketMutation(await key(), async () => {
      const stored = await read()
      const next = change(stored)
      if (next === stored)
        return
      await write(next)
      if (next.basket !== stored.basket || next.placement !== stored.placement || next.attempt !== stored.attempt)
        await syncCartIndex(next)
    })
  }

  /** Only remove the draft that was displayed. Undo belongs to this same checkout and buyer. */
  async function cartEntry() {
    const stored = await read()
    const pending = Boolean(stored.placement || stored.attempt)
    const editable = !pending && !stored.group && stored.basket.length > 0
    const remove = async () => {
      const empty = { ...stored, basket: [], reorderUnavailable: undefined }
      let removed = false
      await update((current) => {
        if (!editable || JSON.stringify(current) !== JSON.stringify(stored))
          return current
        removed = true
        return empty
      })
      if (!removed)
        return null
      return async () => {
        let restored = false
        await update((current) => {
          if (JSON.stringify(current) !== JSON.stringify(empty))
            return current
          restored = true
          return stored
        })
        return restored
      }
    }
    return { pending, placed: Boolean(stored.attempt), currency: stored.currency, basket: stored.basket, remove: editable ? remove : null }
  }

  async function syncCartIndex({ basket, placement, attempt, currency }: Storage): Promise<void> {
    try {
      const owner = await buyer()
      const indexKey = nativeBuyerKeys(api.origin, owner).cartIndex
      // The index is shared by every restaurant on this account.
      await basketMutation(indexKey, async () => {
        const list = await readNativeCartIndex(storage, api.origin, owner, { strict: true })
        const itemCount = basket.reduce((sum, l) => sum + Math.max(0, Number(l.quantity || 0)), 0)
        const subtotalCents = basket.reduce((sum, l) => sum + Math.max(0, Number(l.unitCents || 0)) * Math.max(0, Number(l.quantity || 0)), 0)
        const lineSummary = summarizeCartLines(basket)
        const filtered = list.filter(item => item.slug !== slug)
        // An interrupted checkout remains reachable until its tracking screen opens.
        // Only a flag belongs here. The receipt reference stays in the checkout record.
        if (placement || attempt)
          filtered.unshift({ slug, ...(currency ? { currency } : {}), savedAt: Date.now(), itemCount, subtotalCents, lineSummary, recovery: true })
        else if (itemCount > 0)
          filtered.unshift({ slug, ...(currency ? { currency } : {}), savedAt: Date.now(), itemCount, subtotalCents, lineSummary })
        await writeNativeCartIndex(storage, api.origin, owner, filtered.filter((entry, i) => i < 20 || entry.recovery))
      })
    }
    catch {}
  }

  async function saveBasket(basket: NativeBasketLine[], unavailable: string[] = [], currency?: string): Promise<void> {
    await update((stored) => {
      if (stored.placement)
        throw new Error('Check your submitted order before changing the basket.')
      return { ...stored, ...(currency ? { currency } : {}), basket, reorderUnavailable: basket.length && unavailable.length && !stored.group ? unavailable : undefined }
    })
  }

  /** Remember the group this buyer joined here, or forget it with null. */
  async function saveGroup(group: NativeGroupMembership | null): Promise<void> {
    await update(stored => ({ ...stored, group, reorderUnavailable: group ? undefined : stored.reorderUnavailable }))
  }

  /** An old invitation must not empty a newer basket at the same restaurant. */
  async function completeGroup(code: string) {
    await update((stored) => {
      if (stored.group?.code !== code || stored.placement)
        return stored
      return { ...stored, basket: [], group: null, reorderUnavailable: undefined }
    })
  }

  async function quote(draft: NativeOrderDraft): Promise<CheckoutQuotePricing> {
    let result = await send('/api/orders/quote', 'POST', draft)
    if (result.status === 502 || result.status === 504) {
      await new Promise<void>(resolve => setTimeout(resolve, 150))
      if (!await current())
        throw new Error('Your session changed. Open checkout again.')
      result = await send('/api/orders/quote', 'POST', draft)
    }
    return data(result, 'Could not review this order.')
  }

  async function reserveRescueBag(bagId: number) {
    const owner = await buyer()
    if (!storage?.setIfAbsent || !storage.delete)
      throw new Error('This device could not save the rescue reservation attempt.')
    const slot = nativeBuyerKeys(api.origin, owner).rescue(bagId)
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

  /** The server's attempt, or null when it never received it (or it is not this buyer's). */
  async function readAttempt(session: Awaited<ReturnType<typeof buyer>>, placementKey: string): Promise<CheckoutAttemptView | null> {
    const result = await session.send(`/api/checkout/attempts/${placementKey}`)
    if (result.status === 404)
      return null
    return data<CheckoutAttemptView>(result, 'Could not check your submitted order.')
  }

  // The basket, and any group it was gathered for, end with the order.
  async function settled(placed: NativeAttemptStatus, placementKey: string): Promise<NativeAttemptStatus> {
    const { orderId, trackingToken } = placed.receipt
    await update(stored => stored.placement?.placementKey === placementKey
      ? { basket: [], placement: null, attempt: { placementKey, orderId, trackingToken } }
      : stored)
    return placed
  }

  /** The submission failed on the server: nothing was placed, the basket stays. */
  async function refused(view: CheckoutAttemptView, placementKey: string): Promise<never> {
    await update(stored => stored.placement?.placementKey === placementKey ? { ...stored, placement: null } : stored)
    throw Object.assign(new Error(view.failure?.message || 'Could not place this order.'), { code: view.failure?.code })
  }

  /** Answer a stored or just-lost submission from the server's attempt. */
  async function resolve(placementKey: string, view: CheckoutAttemptView): Promise<NativeAttemptStatus> {
    if (view.receipt)
      return await settled({ receipt: view.receipt, state: view.state }, placementKey)
    if (view.state === 'failed')
      return await refused(view, placementKey)
    throw Object.assign(new Error('Your order is still being confirmed.'), { code: 'attempt_pending' })
  }

  /**
   * Place the reviewed order, or settle the one already sent.
   *
   * The order is sent once with a fresh placement key, saved first so a lost
   * reply can be asked about. After that, only the server's attempt decides:
   * placed, refused, still being written, or never received (the one case
   * where the same submission, with the same key, is sent again).
   */
  async function place(draft?: NativeOrderDraft, expectedTotalCents?: number): Promise<NativeAttemptStatus> {
    const session = await buyer()
    const stored = await read()
    const forget = (placementKey: string) => update(current => current.placement?.placementKey === placementKey ? { ...current, placement: null } : current)

    let placement = stored.placement
    if (placement) {
      const known = await readAttempt(session, placement.placementKey)
      if (known)
        return await resolve(placement.placementKey, known)
    }
    else {
      if (!draft || expectedTotalCents === undefined)
        throw new Error('Review your order before placing it.')
      const placementKey = await host.crypto?.randomUUID()
      if (!placementKey)
        throw new Error('This device could not start a secure checkout.')
      const fresh: NativePlacement = { ...draft, expectedTotalCents, placementKey }
      await update((current) => {
        if (current.placement || JSON.stringify(current.basket) !== JSON.stringify(stored.basket)
          || JSON.stringify(current.group) !== JSON.stringify(stored.group))
          throw new Error('Your basket changed. Review your order again.')
        return { ...current, placement: fresh }
      })
      placement = fresh
    }

    const placementKey = placement.placementKey
    let result: NativeResponse | undefined
    let receipt: NativeReceipt
    try {
      result = await session.send('/api/orders', 'POST', placement)
      if (result.status === 422 || (result.status === 409 && result.body?.code === 'kitchen_paused'))
        await forget(placementKey)
      receipt = data<NativeReceipt>(result, 'Could not check whether your order was placed. Try again.')
    }
    catch (error) {
      // Guest security failed before the order POST. Only this new attempt
      // is known to be unsent. A previous submission may still be committing.
      if (error instanceof Error && 'requestSent' in error && error.requestSent === false) {
        if (!stored.placement)
          await forget(placementKey)
        throw error
      }
      if (result && !result.ok && result.status !== 408 && result.status < 500)
        throw error

      const recovered = await settleBeforeDeadline(() => awaitAttempt(session, placementKey), PLACEMENT_LOOKUP_WINDOW_MS).catch(() => null)
      if (!recovered || recovered === DEADLINE_SENTINEL)
        throw error
      return await resolve(placementKey, recovered)
    }
    // The order exists. Its payment state comes from the attempt.
    const placed = await readAttempt(session, placementKey).catch(() => null)
    return await settled({ receipt, state: placed?.receipt?.orderId === receipt.orderId ? placed.state : null }, placementKey)
  }

  /**
   * Look for a submission whose reply was lost: while the server is still
   * writing it, look again; if it has not arrived, give it one grace period.
   */
  async function awaitAttempt(session: Awaited<ReturnType<typeof buyer>>, placementKey: string): Promise<CheckoutAttemptView | null> {
    const started = Date.now()
    let unseen = 0
    for (;;) {
      const view = await readAttempt(session, placementKey)
      if (view && view.state !== 'created')
        return view
      if (!view && ++unseen > 1)
        return null
      await new Promise<void>(resolve => setTimeout(resolve, view ? PLACEMENT_POLL_MS : Math.max(0, PLACEMENT_ARRIVAL_GRACE_MS - (Date.now() - started))))
    }
  }

  /** Where the placed checkout stands now, or null when there is none (or it is no longer this buyer's). */
  async function status(): Promise<NativeAttemptStatus | null> {
    const session = await buyer()
    const { attempt } = await read()
    if (!attempt)
      return null
    const view = await readAttempt(session, attempt.placementKey)
    if (!view?.receipt || view.receipt.orderId !== attempt.orderId)
      return null
    return { receipt: view.receipt, state: view.state }
  }

  /** Tracking for this order has been opened: checkout no longer shows it. */
  async function acknowledgeTrackedReceipt(trackingToken: string): Promise<void> {
    // A newer order can be placed before this write settles: only the
    // attempt whose tracking was loaded is let go.
    await update(stored => stored.attempt?.trackingToken === trackingToken ? { ...stored, attempt: null } : stored)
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

  /** The group share's browser payment is settled and shown: Android need not restore it. */
  async function acknowledgeGroupPayment(code: string, uuid: string) {
    await forgetNativeBrowserCheckout(api.origin, host, await buyer(), record => record.shareUuid === uuid && record.path.endsWith('?group=' + code))
  }

  /** The order's browser payment is settled and shown: Android need not restore it. */
  async function acknowledgeBrowserPayment(orderId: number): Promise<void> {
    await forgetNativeBrowserCheckout(api.origin, host, await buyer(), record => record.path.endsWith(`?receipt=${orderId}`))
  }

  return { origin: api.origin, send, current, read, cartEntry, saveBasket, saveGroup, completeGroup, quote, reserveRescueBag, place, status, acknowledgeTrackedReceipt, paymentBrowserPath, groupPaymentBrowserPath, acknowledgeGroupPayment, acknowledgeBrowserPayment }
}
