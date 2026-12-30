import type { CheckoutPromo } from '../../../app/Actions/Merchant/promos'
import type { OrderTimes } from '../../../app/Actions/Order/order-times'
import { parseMoneyTextToCents as centsFrom } from '@stacksjs/commerce/modifiers'
import { pageLocale, say } from '../../functions/i18n'
import { apiGet, send } from '../../functions/session'
import type { CartCore, CartLinks, CheckoutSheet, CheckoutStep, PinKind, PinPoint } from './core'
import { NO_PINS, STORE_TIP_CENTS, TIP_PERCENTS } from './core'

/** `2026-12-31` as the reader writes a day. The day itself, so no time zone may move it. */
function formatDay(day: string): string {
  const date = new Date(`${day.slice(0, 10)}T00:00:00Z`)
  return Number.isNaN(date.getTime()) ? day : new Intl.DateTimeFormat(pageLocale(), { dateStyle: 'medium', timeZone: 'UTC' }).format(date)
}

/**
 * The checkout steps and the sheets they open: note, gift, tip, promo, pins, payment and the saved addresses.
 *
 * Part of `cartHandlers` (resources/functions/cart.ts), which builds every
 * part over one page and joins them. What this part needs from the others it
 * reaches through `links`, at call time, so the parts can call each other in
 * any direction without a load order.
 */
export function cartCheckout(core: CartCore, links: CartLinks) {
  const { page, slug, patch, setCheckout, price, itemsById, itemById, setFlow, carried, state } = core
  const basketSize: CartLinks['basketSize'] = (...args) => links.basketSize(...args)
  const checkoutReady: CartLinks['checkoutReady'] = (...args) => links.checkoutReady(...args)
  const itemCanBeAdded: CartLinks['itemCanBeAdded'] = (...args) => links.itemCanBeAdded(...args)
  const placeOrder: CartLinks['placeOrder'] = (...args) => links.placeOrder(...args)
  const qtyOf: CartLinks['qtyOf'] = (...args) => links.qtyOf(...args)
  const refreshQuote: CartLinks['refreshQuote'] = (...args) => links.refreshQuote(...args)
  const remember: CartLinks['remember'] = (...args) => links.remember(...args)
  const updateMenuAndQuote: CartLinks['updateMenuAndQuote'] = (...args) => links.updateMenuAndQuote(...args)

  function goToStep(step: CheckoutStep): void {
    setFlow({ step, sheet: '' })
    if (step === 'tip' && page.checkout().tipPercent)
      setTip(tipFor(page.checkout().tipPercent), page.checkout().tipPercent)
  }

  /**
   * What to offer on the way to checkout.
   *
   * The dishes this place sells most come first, since that is a fact about
   * the place. If it has not sold enough for that to mean anything, the list
   * is filled from the cheap end of the menu, which is where sides and drinks
   * live. Nothing already in the basket, and nothing that cannot be ordered at
   * the time chosen.
   */
  function addonSuggestions(): any[] {
    const chosen = new Set(page.cart().map((line: any) => line.productId))
    const open = [...itemsById().values()].filter(item => !chosen.has(item.id) && itemCanBeAdded(item.id))
    const popular = open.filter(item => item.popular)
    const rest = open.filter(item => !item.popular).sort((a, b) => a.priceCents - b.priceCents)

    return [...popular, ...rest].slice(0, 5)
  }

  /** The offered add-ons, read fresh so a row shows today's price and how many are in the basket. */
  function addonItems(): any[] {
    return (page.flow().addonIds as number[]).map(id => itemById(id)).filter(Boolean)
  }

  /** Whether anything offered was taken, which changes "No thanks" into "Continue". */
  function addonsTaken(): boolean {
    return (page.flow().addonIds as number[]).some(id => qtyOf(id) > 0)
  }

  function setSummaryOpen(open: boolean): void {
    setFlow({ summaryOpen: open })
  }

  /** From the basket towards paying: past the add-ons once, then to the checkout. */
  function startCheckout(): void {
    // Group seam: whoever adds to somebody else's order does not check it out.
    if (basketSize() === 0 || state.basketStore?.pending() || state.basketStore?.guest() || page.checkout().attemptPending || page.checkout().placing)
      return

    if (!page.flow().addonsSeen) {
      const addonIds = addonSuggestions().map(item => item.id)
      if (addonIds.length > 0) {
        setFlow({ step: 'addons', sheet: '', addonIds, addonsSeen: true })
        return
      }
    }

    goToStep('checkout')
  }

  function zeroCourierTip(): boolean {
    return page.checkout().autonomousDelivery && page.menu()?.passConfig?.zeroTipWhenMatched !== false
  }

  function tipIsAsked(): boolean {
    return carried() && !zeroCourierTip()
  }

  /** From the checkout: a tip is asked for when somebody will carry it, otherwise straight to the review. */
  function continueCheckout(): void {
    if (!checkoutReady())
      return
    if (tipIsAsked())
      goToStep('tip')
    else
      startReview()
  }

  function backStep(): void {
    const step: CheckoutStep = page.flow().step
    if (step === 'review')
      cancelReview()
    else if (step === 'tip')
      goToStep('checkout')
    else
      goToStep('cart')
  }

  /**
   * The last look before an order is sent: where it goes, when, what is in
   * it and what it costs, and a way to say "that is the wrong address",
   * which is cheaper for everybody than a cancelled order.
   *
   * Nothing is sent until the buyer confirms. It used to send itself after
   * five seconds, which is a time limit nobody could turn off or extend
   * (WCAG 2.2.1), and too short to read the review with a screen reader.
   */
  function startReview(): void {
    if (!checkoutReady())
      return
    setFlow({ step: 'review', sheet: '' })
  }

  function confirmReview(): void {
    if (state.disposed || page.flow().step !== 'review')
      return
    void placeOrder()
  }

  function cancelReview(): void {
    setFlow({ step: tipIsAsked() ? 'tip' : 'checkout' })
  }

  /* ------------------------------------------------------------ the sheets -- */

  function openSheet(sheet: CheckoutSheet): void {
    const draft = page.checkout()
    const times: OrderTimes | null = draft.orderTimes
    const day = times?.days.find(day => day.date === draft.orderDay) ?? times?.days[0]
    const text = { note: draft.note, gift: draft.gift, instructions: draft.instructions, promo: draft.promo, tip: draft.tipCents ? (draft.tipCents / 100).toFixed(2) : '' } as Record<string, string | undefined>

    setFlow({
      sheet,
      draft: text[sheet] ?? '',
      draftOption: draft.dropoffOption === 'hand' ? 'hand' : 'door',
      draftPhone: draft.phone ?? '',
      draftGiftTo: draft.giftTo ?? '',
      draftDay: day?.date ?? '',
      draftSlot: day?.slots.includes(draft.scheduledFor) ? draft.scheduledFor : day?.slots[0] ?? '',
      draftError: '',
    })
    if (sheet === 'promo' && !promosLoaded)
      void loadPromos()
  }

  let promosLoaded = false

  async function loadPromos(): Promise<void> {
    promosLoaded = true
    const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/promos`).catch(() => null)
    if (!response?.ok) {
      promosLoaded = false
      return
    }
    const { data }: { data: CheckoutPromo[] } = await response.json()
    setFlow({ promos: Array.isArray(data) ? data : [] })
  }

  /** What a listed code takes off, as one line: "20% off · from $15.00 · until 2026-12-31". */
  function promoOffer(promo: CheckoutPromo): string {
    const off = promo.type === 'percentage'
      ? say('promos.summary_percent', '{value}% off').replace('{value}', String(promo.value))
      : say('promos.summary_amount', '{amount} off').replace('{amount}', price(promo.value))
    return [
      off,
      promo.type === 'percentage' && promo.maxCents ? say('checkout.promo_cap', 'up to {amount}').replace('{amount}', price(promo.maxCents)) : '',
      promo.minimumCents ? say('promos.summary_minimum', 'from {amount}').replace('{amount}', price(promo.minimumCents)) : '',
      promo.endsOn ? say('checkout.promo_ends', 'until {date}').replace('{date}', formatDay(promo.endsOn)) : '',
    ].filter(Boolean).join(' · ')
  }

  function toggleAutonomousDelivery(): void {
    if (page.checkout().placing || !page.menu()?.passConfig?.autonomousDeliveryEnabled)
      return
    const next = !page.checkout().autonomousDelivery
    page.checkout.set({
      ...page.checkout(),
      autonomousDelivery: next,
      ...(next && page.menu()?.passConfig?.zeroTipWhenMatched !== false ? { tipCents: 0, tipPercent: 0 } : {}),
    })
    void refreshQuote()
  }

  function promoSummaryTitle(): string {
    const availableCount = page.flow().promos.length
    const appliedCount = page.checkout().promo && (page.quote()?.discountCents ?? 0) > 0 ? 1 : 0
    if (appliedCount > 0) {
      return say('order_flow.promo_applied_available', '{applied} promotion applied, {available} available')
        .replace('{applied}', String(appliedCount))
        .replace('{available}', String(Math.max(0, availableCount - appliedCount)))
    }
    if (availableCount > 0) {
      return say('order_flow.promo_available_only', '{available} promotions available')
        .replace('{available}', String(availableCount))
    }
    return say('checkout.promo_add', 'Add promo code')
  }

  function tipHeadingLabel(): string {
    if (zeroCourierTip())
      return say('order_flow.tip_autonomous_zero', 'Autonomous delivery selected, {amount} courier tip').replace('{amount}', price(0))
    return say('order_flow.tip_heading', 'You\'re tipping {amount}').replace('{amount}', price(page.checkout().tipCents ?? 0))
  }

  /** Apply a listed code straight from the sheet. */
  function applyPromo(code: string): void {
    page.checkout.set({ ...page.checkout(), promo: code, promoError: '' })
    void refreshQuote()
    closeSheet()
  }

  function closeSheet(): void {
    setFlow({ sheet: '', draftError: '' })
  }

  function setDraft(field: string, value: unknown): void {
    setFlow({ [field]: value, draftError: '' })
  }

  function saveSheet(): void {
    const flow = page.flow()

    if (flow.sheet === 'note')
      setCheckout('note', String(flow.draft).trim().slice(0, 500))
    if (flow.sheet === 'gift') {
      const delivered = page.checkout().fulfilment === 'delivery'
      const phone = String(flow.draftPhone).trim().slice(0, 32)
      // The recipient's number is the one the courier calls, so it is the
      // order's contact phone rather than a second field to keep in step.
      page.checkout.set({
        ...page.checkout(),
        gift: String(flow.draft).trim().slice(0, 300),
        giftTo: delivered ? String(flow.draftGiftTo).trim().slice(0, 80) : '',
        ...(delivered ? { phone } : {}),
      })
    }
    if (flow.sheet === 'instructions') {
      page.checkout.set({
        ...page.checkout(),
        instructions: String(flow.draft).trim().slice(0, 500),
        dropoffOption: flow.draftOption === 'hand' ? 'hand' : 'door',
        phone: String(flow.draftPhone).trim().slice(0, 32),
      })
    }
    if (flow.sheet === 'promo') {
      // Checked by the server with the next quote: a code is only as good as
      // the restaurant says it is, today, on this basket.
      page.checkout.set({ ...page.checkout(), promo: String(flow.draft).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40), promoError: '' })
      void refreshQuote()
    }
    if (flow.sheet === 'tip') {
      const cents = centsFrom(flow.draft)
      if (cents === null || cents > 50_000) {
        setFlow({ draftError: say('checkout.tip_invalid', 'Enter an amount, like 5 or 4.50.') })
        return
      }
      setTip(cents)
    }
    if (flow.sheet === 'schedule') {
      if (!flow.draftSlot)
        return
      page.checkout.set({ ...page.checkout(), orderDay: flow.draftDay, scheduledFor: flow.draftSlot, speed: 'standard', timeError: '' })
      remember(page.cart())
      void updateMenuAndQuote()
    }

    closeSheet()
  }

  /* -------------------------------------------------------------- the pins -- */

  /** Where the verified address is, or null until one is confirmed. */
  function addressPoint(): PinPoint | null {
    const address = page.checkout().address
    const latitude = Number(address?.latitude)
    const longitude = Number(address?.longitude)
    return address && Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null
  }

  /** Where a pin is: where the buyer put it, or on the address until they do. */
  function pinPoint(kind: PinKind): PinPoint | null {
    return page.checkout().pins?.[kind] ?? addressPoint()
  }

  /** The same, for the pins being moved in the editor before they are saved. */
  function draftPinPoint(kind: PinKind): PinPoint | null {
    return page.flow().draftPins?.[kind] ?? addressPoint()
  }

  function placedPins(): Partial<Record<PinKind, PinPoint>> | null {
    const pins = page.checkout().pins ?? NO_PINS
    const placed = Object.fromEntries(Object.entries(pins).filter(([, point]) => point))
    return Object.keys(placed).length > 0 ? placed as Partial<Record<PinKind, PinPoint>> : null
  }

  function openPins(): void {
    if (!addressPoint() || page.checkout().placing)
      return
    openSheet('pins')
    setFlow({ pinKind: 'dropoff', draftPins: { ...NO_PINS, ...(page.checkout().pins ?? {}) } })
  }

  /**
   * Keep where the map is showing as the pin being edited.
   *
   * The editor's pin is the middle of the map, so the page hands in the
   * centre whenever the buyer switches pins or finishes.
   */
  function holdPin(center: PinPoint | null | undefined): Record<PinKind, PinPoint | null> {
    const flow = page.flow()
    const draft = { ...flow.draftPins }
    if (center && Number.isFinite(center.latitude) && Number.isFinite(center.longitude))
      draft[flow.pinKind as PinKind] = { latitude: center.latitude, longitude: center.longitude }
    return draft
  }

  function choosePinKind(kind: PinKind, center?: PinPoint | null): void {
    setFlow({ draftPins: holdPin(center), pinKind: kind })
  }

  function savePins(center?: PinPoint | null): void {
    setCheckout('pins', holdPin(center))
    closeSheet()
  }

  function pinHelp(): string {
    const kind: PinKind = page.flow().pinKind
    if (kind === 'entrance')
      return say('checkout.pin_entrance_help', 'Move the pin to the entrance the courier should use.')
    if (kind === 'parking')
      return say('checkout.pin_parking_help', 'Move the pin to where the courier can park or stop.')
    return say('checkout.pin_dropoff_help', 'Move the pin to where the courier will drop off your order.')
  }

  /* ----------------------------------------------------------- the payment -- */

  /**
   * How the buyer means to pay, said before the order is placed.
   *
   * The payment itself is taken straight after, by the payment provider's own
   * form. This choice decides which way of paying that form leads with, so a
   * buyer who said "wallet" is shown the wallet and not a card field.
   */
  function paymentChoices(): Array<{ value: 'card' | 'wallet', label: string, detail: string, icon: string }> {
    const agent = globalThis.navigator?.userAgent ?? ''
    const apple = /iPhone|iPad|Macintosh/.test(agent)
    return [
      {
        value: 'wallet',
        label: apple ? 'Apple Pay' : 'Google Pay',
        detail: say('checkout.pay_wallet_hint', 'Confirm on this device after placing the order.'),
        icon: apple ? 'i-hugeicons-apple' : 'i-hugeicons-google',
      },
      {
        value: 'card',
        label: say('checkout.pay_card', 'Credit or debit card'),
        detail: say('checkout.pay_card_hint', 'Enter the card after placing the order.'),
        icon: 'i-hugeicons-credit-card',
      },
    ]
  }

  function paymentLabel(): string {
    return paymentChoices().find(choice => choice.value === (page.checkout().payment === 'wallet' ? 'wallet' : 'card'))!.label
  }

  function setPayment(value: string): void {
    setCheckout('payment', value === 'wallet' ? 'wallet' : 'card')
    closeSheet()
  }

  function setTip(cents: number, percent = 0): void {
    if (zeroCourierTip())
      return
    page.checkout.set({ ...page.checkout(), tipCents: Math.max(0, Math.round(cents)), tipPercent: percent })
    refreshQuote()
  }

  /* --------------------------------------------------------------- the tip -- */

  /** What a percentage comes to. Of the food, since that is what the courier carried. */
  function tipFor(percent: number): number {
    return Math.round(((page.quote()?.subtotalCents ?? 0) * percent) / 100)
  }

  function tipPresets(): Array<{ percent: number, label: string, amount: string, selected: boolean }> {
    return TIP_PERCENTS.map(percent => ({
      percent,
      label: `${percent}%`,
      amount: price(tipFor(percent)),
      selected: page.checkout().tipPercent === percent,
    }))
  }

  function setTipPercent(percent: number): void {
    // Pressing the chosen one again takes the tip off, which is how a toggle
    // reads to a thumb.
    if (page.checkout().tipPercent === percent)
      setTip(0)
    else
      setTip(tipFor(percent), percent)
  }

  function removePromo(): void {
    page.checkout.set({ ...page.checkout(), promo: '', promoError: '' })
    void refreshQuote()
  }

  /** A small tip for the kitchen, on or off. */
  function toggleStoreTip(): void {
    if (page.checkout().placing)
      return
    setCheckout('storeTip', !page.checkout().storeTip)
    void refreshQuote()
  }

  function storeTipLabel(): string {
    return say('checkout.store_tip', 'Give {amount} to the kitchen').replace('{amount}', price(STORE_TIP_CENTS))
  }

  /** Whether the tip is an amount somebody typed and not one of the percentages. */
  function customTip(): boolean {
    const draft = page.checkout()
    return draft.tipCents > 0 && !draft.tipPercent
  }

  async function loadAddresses(): Promise<void> {
    const response = await apiGet('/api/addresses').catch(() => null)

    if (!response?.ok)
      return

    const data = (await response.json().catch(() => null))?.data
    if (!Array.isArray(data))
      return

    const market = page.menu()?.business.market
    const available = data.filter((address: any) => !address.verifiedMarket || address.verifiedMarket === market)
    page.addresses.set(available)

    // Somebody with one address should never be asked to pick it.
    const preferred = available.find((address: any) => address.verifiedMarket === market)
      ?? available.find((address: any) => address.isDefault) ?? available[0]

    if (preferred && state.addressVersion === 0 && !page.checkout().addressLine.trim())
      chooseAddress(preferred)
  }

  function chooseAddress(address: any): void {
    state.addressVersion += 1
    const prior = page.checkout().address
    const same = prior && address.verifiedMarket && prior.verifiedMarket === address.verifiedMarket
      && (prior.id != null || address.id != null
        ? prior.id === address.id
        : prior.line === address.line && prior.city === address.city && prior.postalCode === address.postalCode)
    page.checkout.set({
      ...page.checkout(),
      pins: same ? page.checkout().pins ?? NO_PINS : NO_PINS,
      address: address.verifiedMarket === page.menu()?.business.market && address.verifiedMarket ? address : null,
      addressLine: address.line,
      addressCity: address.city,
      addressPostalCode: address.postalCode,
      addressLabel: address.label ?? page.checkout().addressLabel,
      addressError: '',
      addressUnavailable: false,
      addressBusy: false,
    })

    refreshQuote()
  }

  async function saveAddress(keep: boolean): Promise<void> {
    const draft = page.checkout()
    const confirmationToken = draft.address?.confirmationToken
    if (draft.addressBusy || (keep && !confirmationToken))
      return

    const version = ++state.addressVersion
    page.checkout.set({ ...draft, addressBusy: true, addressError: '', addressUnavailable: false })
    try {
      const response = keep ? await send('/api/addresses', {
        confirmationToken,
        label: draft.addressLabel,
      }) : await send('/api/addresses/confirm', {
        businessSlug: slug,
        line: draft.addressLine,
        city: draft.addressCity,
        postalCode: draft.addressPostalCode,
      })
      const payload = await response.json()
      if (version !== state.addressVersion)
        return
      if (!response.ok) {
        if (payload.message)
          patch(page.checkout, 'addressError', payload.message)
        else
          patch(page.checkout, 'addressUnavailable', true)
        return
      }
      chooseAddress(payload.data)
      if (keep)
        void loadAddresses()
    }
    catch {
      if (version === state.addressVersion)
        patch(page.checkout, 'addressUnavailable', true)
    }
    finally {
      if (version === state.addressVersion)
        patch(page.checkout, 'addressBusy', false)
    }
  }

  return {
    goToStep,
    addonSuggestions,
    addonItems,
    addonsTaken,
    setSummaryOpen,
    startCheckout,
    continueCheckout,
    backStep,
    startReview,
    confirmReview,
    cancelReview,
    openSheet,
    loadPromos,
    promoOffer,
    toggleAutonomousDelivery,
    promoSummaryTitle,
    tipHeadingLabel,
    applyPromo,
    closeSheet,
    setDraft,
    saveSheet,
    addressPoint,
    pinPoint,
    draftPinPoint,
    placedPins,
    openPins,
    holdPin,
    choosePinKind,
    savePins,
    pinHelp,
    paymentChoices,
    paymentLabel,
    setPayment,
    setTip,
    tipFor,
    tipPresets,
    setTipPercent,
    removePromo,
    toggleStoreTip,
    storeTipLabel,
    customTip,
    loadAddresses,
    chooseAddress,
    saveAddress,
  }
}

export type CartCheckout = ReturnType<typeof cartCheckout>
