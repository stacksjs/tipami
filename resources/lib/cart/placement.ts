import { groupBillUrl } from '../order-payment'
import type { CheckoutAttemptView } from '../../../app/Actions/Order/checkout-attempt'
import { hasPendingPlacement } from '../../../app/Shared/commerce-extensions'
import { uploadPhoto } from '../order-photos'
import { say } from '../../functions/i18n'
import { apiGet, send } from '../../functions/session'
import type { CartCore, CartLinks, DoorPhoto } from './core'
import { MAX_DOOR_PHOTOS, STORE_TIP_CENTS, newFlow } from './core'

/**
 * Pricing and placing the order: the quote, the attempt that survives a reload, the receipt and the door photos.
 *
 * Part of `cartHandlers` (resources/functions/cart.ts), which builds every
 * part over one page and joins them. What this part needs from the others it
 * reaches through `links`, at call time, so the parts can call each other in
 * any direction without a load order.
 */
export function cartPlacement(core: CartCore, links: CartLinks) {
  const { page, slug, tableCode, tabId, tableOrder, patch, price, lines, setFlow, state } = core
  const basketSize: CartLinks['basketSize'] = (...args) => links.basketSize(...args)
  const forget: CartLinks['forget'] = (...args) => links.forget(...args)
  const placedPins: CartLinks['placedPins'] = (...args) => links.placedPins(...args)
  const refreshMenuTime: CartLinks['refreshMenuTime'] = (...args) => links.refreshMenuTime(...args)
  const refreshOrderTimes: CartLinks['refreshOrderTimes'] = (...args) => links.refreshOrderTimes(...args)
  const remember: CartLinks['remember'] = (...args) => links.remember(...args)
  const storedBasket: CartLinks['storedBasket'] = (...args) => links.storedBasket(...args)
  let quoteVersion = 0
  let attemptRequest: Record<string, unknown> | null = null

  /**
   * The address travels with the quote as well as with the order.
   *
   * The delivery fee is worked out from the distance, so quoting without an
   * address and charging with one would move the total at the last step, which
   * is the one moment nobody forgives.
   */
  function deliveryFields(): Record<string, unknown> {
    const checkout = page.checkout()

    if (checkout.fulfilment !== 'delivery')
      return {}

    return {
      deliveryAddressId: checkout.address?.id,
      deliveryAddressToken: checkout.address?.confirmationToken,
      dropoffOption: checkout.dropoffOption === 'hand' ? 'hand' : 'door',
      deliveryInstructions: checkout.instructions ?? '',
      contactPhone: checkout.phone ?? '',
      // A scheduled order is carried at its time; priority is about now.
      deliverySpeed: checkout.speed === 'priority' && !checkout.scheduledFor ? 'priority' : 'standard',
      // Only what was placed. The server keeps a pin if it is near the verified address.
      ...(placedPins() ? { pins: placedPins() } : {}),
    }
  }

  function walletCreditBalanceLabel(): string {
    return say('checkout.wallet_credit_balance', '{amount} available')
      .replace('{amount}', price(page.quote()?.walletCreditAvailableCents ?? 0))
  }

  function walletCreditActionLabel(): string {
    const quote = page.quote()
    return quote?.walletCreditAppliedCents
      ? say('checkout.wallet_credit_remove', 'Remove credit')
      : say('checkout.wallet_credit_apply', 'Apply {amount}').replace('{amount}', price(quote?.walletCreditUsableCents ?? 0))
  }

  async function toggleWalletCredit(): Promise<void> {
    const draft = page.checkout()
    const quote = page.quote()
    if (!quote || draft.placing || draft.quoting || draft.timingLoading || draft.attemptPending)
      return
    const cents = quote.walletCreditAppliedCents ? 0 : quote.walletCreditUsableCents
    if (cents === undefined || !Number.isSafeInteger(cents) || cents < 0 || cents === (draft.walletCreditCents ?? 0))
      return
    patch(page.checkout, 'walletCreditCents', cents)
    await refreshQuote()
  }

  async function toggleLoyaltyReward(): Promise<void> {
    const draft = page.checkout()
    const quote = page.quote()
    if (!quote?.loyaltyRewardAvailableCents || draft.placing || draft.quoting || draft.timingLoading || draft.attemptPending)
      return
    patch(page.checkout, 'useLoyaltyReward', !quote.loyaltyRewardAppliedCents)
    await refreshQuote()
  }

  function loyaltyRewardLabel(pricing: { loyaltyRewardAppliedCents?: number, loyaltyRewardAvailableCents?: number }): string {
    if (pricing.loyaltyRewardAppliedCents) {
      return say('tipami_features.checkout_loyalty_applied', '{amount} stamp reward applied')
        .replace('{amount}', price(pricing.loyaltyRewardAppliedCents))
    }
    return say('tipami_features.checkout_loyalty_save', 'Save {amount} on this order')
      .replace('{amount}', price(pricing.loyaltyRewardAvailableCents ?? 0))
  }

  function loyaltyRewardActionLabel(): string {
    return page.quote()?.loyaltyRewardAppliedCents
      ? say('tipami_features.checkout_loyalty_remove', 'Remove reward')
      : say('tipami_features.checkout_loyalty_cta', 'Apply reward')
  }

  function walletQuoteRejected(code?: string): boolean {
    return code === 'wallet_credit_amount' || code === 'wallet_checkout_unavailable' || code === 'wallet_card_minimum'
  }

  function checkoutRequest(walletCreditCents: number = page.checkout().walletCreditCents ?? 0): Record<string, unknown> {
    const config = page.menu()?.passConfig
    const autonomous = page.checkout().fulfilment === 'delivery' && page.checkout().autonomousDelivery && config?.autonomousDeliveryEnabled === true
    return {
      businessSlug: slug,
      fulfilment: page.checkout().fulfilment,
      scheduledFor: page.checkout().scheduledFor || null,
      autonomousDelivery: Boolean(autonomous),
      tipCents: page.checkout().fulfilment === 'delivery' && (!autonomous || config?.zeroTipWhenMatched === false) ? page.checkout().tipCents : 0,
      notes: page.checkout().note,
      giftMessage: page.checkout().gift ?? '',
      giftRecipient: page.checkout().fulfilment === 'delivery' ? page.checkout().giftTo ?? '' : '',
      storeTipCents: page.checkout().storeTip && !tableOrder ? STORE_TIP_CENTS : 0,
      paymentPreference: page.checkout().payment === 'wallet' ? 'wallet' : 'card',
      promoCode: page.checkout().promo ?? '',
      ...(page.checkout().useLoyaltyReward ? { useLoyaltyReward: true } : {}),
      ...(walletCreditCents > 0 ? { walletCreditCents } : {}),
      lines: lines(),
      ...(tableOrder ? { tableCode, tabId } : {}),
      ...deliveryFields(),
      // Group seam: the group is named and the server reads its lines.
      ...(state.basketStore?.active() ? state.basketStore.request() : {}),
    }
  }

  function reportCheckoutError(payload: { code?: string, message?: string }, fallback = ''): void {
    if (payload.code === 'order_closed' || payload.code === 'order_time_unavailable') {
      patch(page.checkout, 'timeError', payload.message || fallback)
      if (page.cartOpen())
        void refreshOrderTimes()
      return
    }
    if (payload.code === 'address_unconfirmed' || payload.code === 'address_outside_delivery') {
      page.checkout.set({
        ...page.checkout(),
        address: payload.code === 'address_unconfirmed' ? null : page.checkout().address,
        addressError: payload.message || fallback,
      })
      return
    }
    if (payload.code === 'promo_invalid') {
      // The code comes off and the reason stays, so the total shown is one
      // the server would charge and the buyer knows why it went back up.
      page.checkout.set({ ...page.checkout(), promo: '', promoError: payload.message || fallback })
      void refreshQuote()
      return
    }
    if (payload.code === 'loyalty_reward_unavailable') {
      patch(page.checkout, 'useLoyaltyReward', false)
      void refreshQuote(false, payload.message || fallback)
      return
    }
    if (payload.code === 'group_unavailable')
      state.basketStore?.settled()
    if (payload.code === 'menu_item_time_unavailable')
      void refreshMenuTime(true)
    page.cartError.set(payload.message || fallback)
  }

  async function refreshQuote(reloadTimes = false, notice = ''): Promise<void> {
    if (page.checkout().attemptPending)
      return

    const version = ++quoteVersion
    if (page.flow().step === 'review')
      setFlow({ step: 'checkout' })
    page.checkout.set({ ...page.checkout(), quoting: true, quoteFailed: false })
    page.cartError.set('')

    if ((reloadTimes || !state.orderTimesLoaded) && basketSize() > 0)
      await refreshOrderTimes()
    if (reloadTimes && version === quoteVersion)
      await refreshMenuTime()
    if (version !== quoteVersion)
      return

    const draft = page.checkout()
    const needsTime = !tableOrder && (draft.timingLoading || draft.timingFailed
      || (!draft.scheduledFor && (draft.orderDay || draft.timeError || draft.orderTimes?.state === 'closed')))
    // Group seam: a guest's lines are priced when the host checks out, not here.
    const empty = basketSize() === 0
    if (empty || state.basketStore?.guest() || needsTime || draft.menuTimingLoading || (draft.fulfilment === 'delivery' && !draft.address)) {
      page.quote.set(null)
      page.checkout.set({ ...page.checkout(), quoting: false, ...(empty ? { walletCreditCents: 0, useLoyaltyReward: false } : {}) })
      return
    }

    try {
      const response = await send('/api/orders/quote', checkoutRequest(), AbortSignal.timeout(15_000))
      const payload = await response.json()

      if (version === quoteVersion) {
        page.quote.set(response.ok ? payload.data : null)
        if (!response.ok) {
          if (draft.walletCreditCents && walletQuoteRejected(payload.code)) {
            patch(page.checkout, 'walletCreditCents', 0)
            await refreshQuote(false, payload.message || notice)
          }
          else {
            reportCheckoutError(payload)
          }
        }
        else {
          patch(page.checkout, 'timeError', '')
          if (notice)
            page.cartError.set(notice)
        }
      }
    }
    catch {
      if (version === quoteVersion) {
        page.quote.set(null)
        patch(page.checkout, 'quoteFailed', true)
      }
    }
    finally {
      if (version === quoteVersion)
        patch(page.checkout, 'quoting', false)
    }
  }

  function rememberAttempt(): void {
    const savedKey = storedBasket()?.placementKey
    if (!savedKey || savedKey === state.placementKey)
      remember(page.cart(), 'attempt')
  }

  function clearAttempt(): void {
    attemptRequest = null
    patch(page.checkout, 'attemptPending', false)
    links.releasePending()
  }

  function showReceipt(data: any): void {
    quoteVersion += 1
    const stored = storedBasket()
    if (stored?.placementKey === state.placementKey)
      forget()
    state.placementKey = null
    attemptRequest = null
    page.cart.set([])
    page.quote.set(null)
    const draft = page.checkout()
    page.checkout.set({
      ...draft,
      attemptPending: false,
      quoting: false,
      tipCents: 0,
      tipPercent: 0,
      speed: 'standard',
      gift: '',
      giftTo: '',
      promo: '',
      promoError: '',
      storeTip: false,
      walletCreditCents: 0,
      useLoyaltyReward: false,
      note: '',
      orderDay: draft.orderTimes?.state === 'closed' ? draft.orderTimes.days[0]?.date ?? '' : '',
      scheduledFor: '',
      timeError: '',
    })
    const tabUrl = tableOrder ? `/t/${encodeURIComponent(tableCode)}` : null
    if (draft.scheduledFor)
      void refreshMenuTime()
    page.flow.set(newFlow())
    page.placed.set({ ...data, tabUrl, fulfilment: data.fulfilment ?? draft.fulfilment })
    // Group seam: a placed group is closed, and its page should say so.
    state.basketStore?.settled()
  }

  /**
   * Ask the server where the submitted checkout stands (its checkout attempt,
   * `GET /api/checkout/attempts/{key}`), and act on the answer:
   *
   * - `placed`: the order exists, and its receipt is shown.
   * - `pending`: the server is still writing it. The attempt stays pending.
   * - `refused`: placement turned it down. Nothing was ordered; the reason is
   *   shown on the checkout step, and the same key may be sent again.
   * - `unknown`: the server never received it.
   */
  async function readAttempt(): Promise<'placed' | 'pending' | 'refused' | 'unknown'> {
    if (!state.placementKey)
      return 'unknown'

    const response = await apiGet(`/api/checkout/attempts/${encodeURIComponent(state.placementKey)}`, 'no-store', AbortSignal.timeout(15_000))
    if (response.status === 404)
      return 'unknown'
    if (!response.ok)
      throw new Error('Could not recover the checkout response')

    const { data } = await response.json() as { data: CheckoutAttemptView }
    if (data.receipt) {
      finishPlacement(data.receipt)
      page.cartOpen.set(true)
      return 'placed'
    }
    if (data.state === 'failed') {
      clearAttempt()
      setFlow({ step: 'checkout' })
      page.quote.set(null)
      reportCheckoutError({ code: data.failure?.code, message: data.failure?.message }, say('checkout.could_not_place', 'That order could not be placed.'))
      return 'refused'
    }
    page.cartError.set(say('checkout.attempt_pending', 'We have not confirmed your order yet. Retry checkout to check whether it went through.'))
    return 'pending'
  }

  /* --------------------------------------- photographs for the courier -- */

  function doorPhotos(): DoorPhoto[] {
    return page.doorPhotos?.() ?? []
  }

  /** Take the pictures a file input was just given, up to what an order keeps. */
  function addDoorPhotos(event: { target: { files?: ArrayLike<Blob> | null, value: string } }): void {
    const room = MAX_DOOR_PHOTOS - doorPhotos().length
    const picked = Array.from(event.target.files ?? []).slice(0, Math.max(0, room))
    // The same file can be chosen again after it was removed.
    event.target.value = ''
    if (!page.doorPhotos || picked.length === 0)
      return

    page.doorPhotos.set([
      ...doorPhotos(),
      ...picked.map(file => ({ id: crypto.randomUUID(), file, src: URL.createObjectURL(file) })),
    ])
  }

  function removeDoorPhoto(id: string): void {
    const gone = doorPhotos().find(photo => photo.id === id)
    if (!gone)
      return
    URL.revokeObjectURL(gone.src)
    page.doorPhotos?.set(doorPhotos().filter(photo => photo.id !== id))
  }

  function doorPhotosLabel(): string {
    const count = doorPhotos().length
    return count === 1
      ? say('checkout.door_photos_one', '1 photo for the courier')
      : say('checkout.door_photos_many', '{count} photos for the courier').replace('{count}', String(count))
  }

  // Files that could not be attached belong only to this receipt. A retry
  // sends those files alone, and never re-enters the placement path.
  let retryFiles: Blob[] = []

  async function retryDoorPhotos(): Promise<void> {
    const receipt = page.placed()
    if (!receipt || receipt.photosSending || !retryFiles.length || state.disposed)
      return
    const url = `/api/orders/track/${encodeURIComponent(receipt.trackingToken)}/photos`
    page.placed.set({ ...receipt, photosUnsent: 0, photosSending: true })
    const failed: Blob[] = []
    for (const file of retryFiles) {
      if (!(await uploadPhoto(url, file, 'instruction')).ok)
        failed.push(file)
    }
    if (!state.disposed && page.placed()?.trackingToken === receipt.trackingToken) {
      retryFiles = failed
      page.placed.set({ ...receipt, photosUnsent: failed.length, photosSending: false })
    }
  }

  function finishPlacement(data: any): void {
    if (!Number.isSafeInteger(data?.orderId) || data.orderId < 1 || typeof data.trackingToken !== 'string' || !data.trackingToken.trim())
      throw new Error('The checkout response did not contain a receipt')

    showReceipt(data)
    const chosen = doorPhotos()
    retryFiles = page.placed()?.fulfilment === 'delivery' ? chosen.map(photo => photo.file) : []
    for (const photo of chosen)
      URL.revokeObjectURL(photo.src)
    page.doorPhotos?.set([])
    void retryDoorPhotos()
  }

  async function placeOrder(): Promise<void> {
    const draft = page.checkout()
    const reviewedQuote = page.quote()
    if (draft.placing || page.placed() || (!draft.attemptPending && (state.basketStore?.pending() || state.basketStore?.guest() || draft.quoting || draft.timingLoading || !reviewedQuote)))
      return

    if (!draft.attemptPending && hasPendingPlacement(storedBasket())) {
      page.cartError.set(say('checkout.other_attempt_pending', 'An order from another tab is awaiting confirmation. Reload this page to check it before ordering again.'))
      return
    }

    patch(page.checkout, 'placing', true)
    page.cartError.set('')

    try {
      if (draft.attemptPending) {
        // Check the receipt before retrying, even in the tab that submitted
        // the order. Only a 404 allows the original request to be replayed.
        if (await readAttempt() !== 'unknown')
          return
        if (!attemptRequest) {
          // After a reload the private delivery details must be re-entered.
          // Keep the same key if the first request arrives after this check.
          clearAttempt()
          if (basketSize() > 0)
            void refreshQuote(true)
          return
        }
      }

      if (!attemptRequest) {
        // A new attempt, not one being resumed: the guard above saw the reviewed quote.
        if (!reviewedQuote)
          return
        state.placementKey ??= crypto.randomUUID()
        attemptRequest = { ...checkoutRequest(reviewedQuote.walletCreditAppliedCents ?? 0), placementKey: state.placementKey, expectedTotalCents: reviewedQuote.totalCents }
        patch(page.checkout, 'attemptPending', true)
        rememberAttempt()
      }

      const response = await send('/api/orders', attemptRequest, AbortSignal.timeout(30_000))
      const payload = await response.json().catch(() => ({}))
      if (response.ok) {
        finishPlacement(payload.data)
        return
      }

      if (response.status === 409 && payload.code === 'order_attempt_conflict' && await readAttempt() !== 'unknown')
        return

      if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 422 || response.status === 409) {
        const attemptCredit = attemptRequest.walletCreditCents
        clearAttempt()
        // Back to where the reason can be read and the order put right.
        setFlow({ step: 'checkout' })
        page.quote.set(null)
        if (attemptCredit && walletQuoteRejected(payload.code)) {
          patch(page.checkout, 'walletCreditCents', 0)
          await refreshQuote(false, payload.message)
          return
        }
        if (payload.code === 'order_total_changed') {
          const refreshedVersion = quoteVersion + 1
          await refreshQuote()
          if (quoteVersion !== refreshedVersion || !page.quote())
            return
        }
        reportCheckoutError(payload, say('checkout.could_not_place', 'That order could not be placed.'))
        return
      }

      // A transient response does not settle whether the order was written.
      page.cartError.set(say('checkout.attempt_pending', 'We have not confirmed your order yet. Retry checkout to check whether it went through.'))
    }
    catch {
      // A lost reply leaves the attempt pending, with the same key on retry, while informing the buyer.
      page.cartError.set(say('checkout.attempt_pending', 'We have not confirmed your order yet. Retry checkout to check whether it went through.'))
    }
    finally {
      patch(page.checkout, 'placing', false)
    }
  }


  function dispose(): void {
    state.disposed = true
    retryFiles = []
    // A page with no checkout of its own has no door photos to let go of.
    for (const photo of doorPhotos())
      URL.revokeObjectURL(photo.src)
  }

  function checkoutReady(): boolean {
    const draft = page.checkout()
    return !state.basketStore?.pending() && Boolean(page.quote()) && !draft.quoting && !draft.placing && !draft.timingLoading
  }

  async function startGroupSplit(): Promise<void> {
    const draft = page.checkout()
    const request = checkoutRequest()
    const quote = page.quote()
    if (!request.groupCode || !quote || !checkoutReady() || draft.attemptPending || draft.walletCreditCents || draft.payment === 'wallet' || draft.useLoyaltyReward)
      return
    patch(page.checkout, 'placing', true)
    page.cartError.set('')
    try {
      const code = String(request.groupCode)
      const response = await send('/api/groups/' + encodeURIComponent(code) + '/split', { ...request, expectedTotalCents: quote.totalCents }, AbortSignal.timeout(30_000))
      if (response.ok) {
        globalThis.location.assign(groupBillUrl(code))
        return
      }
      reportCheckoutError(await response.json(), say('group_order.failed_split', 'Could not split this bill.'))
    }
    catch {
      page.cartError.set(say('group_order.failed_split', 'Could not split this bill.'))
    }
    finally {
      patch(page.checkout, 'placing', false)
    }
  }

  /** The line under "order placed", with the restaurant's name in it. */
  function placedBody(name: string): string {
    return say('checkout.placed_body', '{name} has it, and the kitchen has started. You can follow it from here.')
      .replace('{name}', name)
  }

  /** The delivery fee without the parts shown on their own lines. */
  function baseDeliveryCents(): number {
    const quote = page.quote()
    return quote ? (quote.baseDeliveryFeeCents ?? Math.max(0, quote.deliveryFeeCents - (quote.distanceFeeCents ?? 0) - (quote.priorityFeeCents ?? 0))) : 0
  }

  /** The undiscounted base delivery fee shown crossed out beside a pass waiver. */
  function originalBaseDeliveryCents(): number {
    const quote = page.quote()
    return quote
      ? (quote.originalBaseDeliveryFeeCents ?? Math.max(0, (quote.originalDeliveryFeeCents ?? quote.deliveryFeeCents) - (quote.distanceFeeCents ?? 0) - (quote.originalPriorityFeeCents ?? quote.priorityFeeCents ?? 0)))
      : 0
  }

  /** The undiscounted priority fee shown crossed out beside a pass waiver. */
  function originalPriorityFeeCents(): number {
    const quote = page.quote()
    return quote ? (quote.originalPriorityFeeCents ?? ((quote.priorityFeeCents ?? 0) + (quote.priorityFeeSavedCents ?? 0))) : 0
  }

  return {
    deliveryFields,
    walletCreditBalanceLabel,
    walletCreditActionLabel,
    toggleWalletCredit,
    toggleLoyaltyReward,
    loyaltyRewardLabel,
    loyaltyRewardActionLabel,
    walletQuoteRejected,
    checkoutRequest,
    reportCheckoutError,
    refreshQuote,
    rememberAttempt,
    clearAttempt,
    showReceipt,
    readAttempt,
    doorPhotos,
    addDoorPhotos,
    removeDoorPhoto,
    doorPhotosLabel,
    retryDoorPhotos,
    finishPlacement,
    placeOrder,
    dispose,
    checkoutReady,
    startGroupSplit,
    placedBody,
    baseDeliveryCents,
    originalBaseDeliveryCents,
    originalPriorityFeeCents,
  }
}

export type CartPlacement = ReturnType<typeof cartPlacement>
