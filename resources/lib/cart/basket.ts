import { MAX_LINE_QUANTITY } from '../../../app/Actions/Order/order-limits'
import { buildConfiguredLine as basketLine, configuredLineCents as basketLineCents, defaultModifierChoices as defaultChoices } from '@stacksjs/commerce/modifiers'
import { basketLineName, hasPendingPlacement } from '../../../app/Shared/commerce-extensions'
import { browserCartKey } from '../buyer-storage'
import { say } from '../../functions/i18n'
import type { BasketStore, CartCore, CartLinks, CheckoutState, StoredBasket } from './core'
import { decodeBasket } from './snapshot'

/**
 * The basket: the lines chosen, kept for a day in this browser, and counted and priced for the drawer.
 *
 * Part of `cartHandlers` (resources/functions/cart.ts), which builds every
 * part over one page and joins them. What this part needs from the others it
 * reaches through `links`, at call time, so the parts can call each other in
 * any direction without a load order.
 */
export function cartBasket(core: CartCore, links: CartLinks) {
  const { page, slug, search, tabId, tableOrder, patch, currency, price, itemsById, itemById, lines, setFlow, state } = core
  const openItem: CartLinks['openItem'] = (...args) => links.openItem(...args)
  const refreshQuote: CartLinks['refreshQuote'] = (...args) => links.refreshQuote(...args)
  const reloadCheckoutTimes: CartLinks['reloadCheckoutTimes'] = (...args) => links.reloadCheckoutTimes(...args)
  let nextRow = 0

  /* ------------------------------------------------------------- keeping -- */

  /*
   * The basket, kept where a reload cannot reach it.
   *
   * It used to live only in the page: `const cart = state([])`, declared by
   * every generated place page, emptied by the first refresh or by following
   * a link to the reviews and coming back. Nothing said so - the drawer just
   * opened onto nothing, as if the last ten minutes had not happened.
   *
   * Store the draft key before checkout so a refresh can check its result.
   * Delivery confirmation and payment details stay out of browser storage.
   */

  function cartKey(): string {
    // Keyed by slug, because two restaurants are two baskets: half an order
    // from one appearing under another's name is worse than having lost it.
    return browserCartKey(slug, tableOrder ? String(tabId) : undefined)
  }

  /* ---- the group-order seam: see `BasketStore` ---- */

  function useBasketStore(store: BasketStore | null): void {
    state.basketStore = store
  }

  /** Lines as a store kept them, read against the menu like a restored basket. */
  function basketFrom(stored: any[]): any[] {
    const index = itemsById()
    return stored.filter(line => line?.productId).map(line => [index.get(Number(line.productId)), line] as const)
      .filter(([item]) => Boolean(item))
      .map(([item, line]) => relineFrom(item, line))
  }

  /** How many lines there are to price: this basket's, or the whole group's. */
  function basketSize(): number {
    return state.basketStore?.active() ? state.basketStore.size() : page.cart().length
  }
  /* ---- end of the seam's own functions ---- */

  function remember(lines: any[], source: 'basket' | 'attempt' = 'basket'): void {
    if (lines.length > 0)
      state.placementKey ??= crypto.randomUUID()

    // Group seam: the group keeps the lines. A placement attempt is still
    // written here as well, since recovering it after a reload reads this copy.
    if (state.basketStore?.active()) {
      state.basketStore.save(lines)
      if (!page.checkout().attemptPending)
        return
    }

    // Another tab can be awaiting a receipt even for this same basket key.
    // Only the placement and recovery paths may replace a pending record.
    if (source === 'basket' && hasPendingPlacement(storedBasket()))
      return

    try {
      if (lines.length === 0 && !page.checkout().attemptPending) {
        forget()
        state.placementKey = null
        return
      }

      const biz = page.menu()?.business
      localStorage.setItem(cartKey(), JSON.stringify({
        savedAt: Date.now(),
        businessName: biz?.name || slug,
        photo: biz?.photo || '',
        currency: biz?.currency || 'usd',
        // Cart summaries have no menu to look up the current option prices.
        lines: lines.map(line => ({ ...line, unitCents: basketLineCents(itemById(line.productId), { ...line, quantity: 1 }) })),
        placementKey: state.placementKey,
        attemptPending: Boolean(page.checkout().attemptPending),
        ...(!tableOrder ? { fulfilment: page.checkout().fulfilment } : {}),
        ...(page.checkout().scheduledFor ? { scheduledFor: page.checkout().scheduledFor } : {}),
      }))
      globalThis.dispatchEvent?.(new Event('tipami:cart-changed'))
    }
    catch {
      // The current page still has its draft and placement attempt in memory.
    }
  }

  function forget(): void {
    try {
      localStorage.removeItem(cartKey())
      globalThis.dispatchEvent?.(new Event('tipami:cart-changed'))
    }
    catch {}
  }

  /** Set the basket, and keep the written copy in step with it. */
  function setCart(lines: any[]): void {
    page.cart.set(lines)
    remember(lines)
  }

  function editCart(lines: any[]): void {
    if (state.basketStore?.frozen?.() || page.checkout().placing || page.checkout().attemptPending)
      return

    setCart(lines)
    void refreshQuote()
  }

  function storedBasket(): StoredBasket | null {
    try {
      const raw = localStorage.getItem(cartKey())
      if (!raw)
        return null

      const stored = decodeBasket(raw)
      if (!stored)
        forget()
      return stored
    }
    catch {
      return null
    }
  }

  /** Restore the key first. Rebuilding item lines requires a live menu, checking a receipt does not. */
  function restorePending(): boolean {
    const stored = storedBasket()
    if (!stored?.placementKey || !hasPendingPlacement(stored))
      return false
    state.placementKey = stored.placementKey
    patch(page.checkout, 'attemptPending', true)
    if (search.get('openCart') === '1')
      page.cartOpen.set(true)
    return true
  }

  /** A refusal or 404 can arrive before menu hydration. Keep the original draft for that later pass. */
  function releasePending(): void {
    const stored = storedBasket()
    if (stored?.placementKey && stored.placementKey !== state.placementKey)
      return
    if (stored && hasPendingPlacement(stored) && !page.cart().length && stored.lines.length) {
      try {
        localStorage.setItem(cartKey(), JSON.stringify({ ...stored, attemptPending: false }))
        globalThis.dispatchEvent?.(new Event('tipami:cart-changed'))
      }
      catch {}
      return
    }
    remember(page.cart(), 'attempt')
  }

  /**
   * One stored line, read again against the menu as it stands today.
   *
   * The name, the photograph and the unit price come from the menu rather
   * than from the copy saved with the line, and an option that has since come
   * off the item goes with it. What the basket shows has to be what the
   * server would price, and the server prices from the menu it has.
   */
  function relineFrom(item: any, line: any): any {
    const wanted = (Array.isArray(line.modifierIds) ? line.modifierIds : []).map(Number)
    const modifierIds: number[] = []
    const labels: string[] = []

    const names = new Map<number, string>()
    for (const group of item.groups ?? []) {
      for (const option of group.options)
        names.set(option.id, option.name)
    }
    for (const id of wanted) {
      const name = names.get(id)
      if (name !== undefined) {
        modifierIds.push(id)
        labels.push(name)
      }
    }

    return {
      rowKey: `basket:${++nextRow}`,
      productId: item.id,
      name: item.name,
      photo: item.photo,
      photoBlur: item.photoBlur,
      unitCents: item.priceCents,
      quantity: Math.max(1, Math.min(MAX_LINE_QUANTITY, Math.floor(Number(line.quantity)) || 1)),
      modifierIds,
      labels,
      notes: String(line.notes ?? '').slice(0, 300),
    }
  }

  /**
   * Put the basket back.
   *
   * Only once the menu has answered: a row's price and its steppers are read
   * through `itemById`, so restoring first would put lines on the screen that
   * cannot say what they cost or be added to.
   *
   * A dish that has come off the menu is dropped rather than kept, and the
   * rest of the basket survives it. The alternative - refusing the whole
   * basket over one delisted side - throws away more than the kitchen did.
   * Whatever is left is re-quoted, so the total under it is today's.
   */
  function restoreCart(sync = false): void {
    if (!page.menu() || (!sync && page.cart().length > 0))
      return

    const stored = storedBasket()

    if (sync) {
      page.cart.set([])
      page.quote.set(null)
      state.placementKey = null
      page.reorderUnavailable?.set([])
      page.checkout.set({ ...page.checkout(), orderDay: '', timeError: '', scheduledFor: '' })
      if (!stored)
        void refreshQuote()
    }
    if (!stored)
      return

    const index = itemsById()
    const lines: any[] = []

    for (const line of stored.lines) {
      const item = index.get(Number(line.productId))

      if (item)
        lines.push(relineFrom(item, line))
    }

    state.placementKey = typeof stored.placementKey === 'string' ? stored.placementKey : null
    // A receipt lookup may return 404. Keep the original choices for the
    // next quote, subject to the current menu and available time slots.
    if (!tableOrder) {
      if (fulfilmentChoices().some(choice => choice.value === stored.fulfilment))
        patch(page.checkout, 'fulfilment', stored.fulfilment)
      if (typeof stored.scheduledFor === 'string' && stored.scheduledFor)
        patch(page.checkout, 'scheduledFor', stored.scheduledFor)
    }
    if (hasPendingPlacement(stored)) {
      patch(page.checkout, 'attemptPending', true)
      if (search.get('openCart') === '1')
        page.cartOpen.set(true)
      page.cart.set(lines)
      return
    }

    if (sync) {
      page.cart.set(lines)
      void refreshQuote()
    }
    else {
      editCart(lines)
    }
    if (search.get('openCart') === '1' && lines.length > 0) {
      if (Array.isArray(stored.reorderUnavailable))
        page.reorderUnavailable?.set(stored.reorderUnavailable.filter(item => typeof item === 'string'))
      page.cartOpen.set(true)
    }
  }

  /* ---------------------------------------------------------------- rows -- */

  /**
   * How many of this dish are in the basket, across every line of it.
   *
   * A margherita with olives and one without are two lines - they are two
   * different things to cook - but the row on the menu is one row, and the
   * number on it is the answer to "how many of these am I getting".
   */
  function qtyOf(id: number): number {
    return page.cart()
      .filter((line: any) => line.productId === Number(id))
      .reduce((total: number, line: any) => total + line.quantity, 0)
  }

  /**
   * The plus button on a menu row.
   *
   * An item with choices to make opens the drawer instead of going straight
   * in: adding a pizza that needs a size picked would put a line in the basket
   * that the server refuses at placement, and the refusal would arrive at the
   * end, on the order, rather than at the row that caused it.
   *
   * An item already in the basket takes the shortcut even when it has groups,
   * because the choices have already been made once and repeating the drawer
   * to say "the same again" is the slower answer to the more common question.
   */
  function addOne(id: number): void {
    if (page.checkout().attemptPending) {
      openCart()
      return
    }
    if (page.checkout().placing)
      return

    const item = itemById(id)

    if (!item || !itemCanBeAdded(id))
      return

    const existing = lastLineFor(id)
    const line = page.cart()[existing]

    if (line) {
      setLineQuantity(existing, line.quantity + 1)
      return
    }

    if ((item.groups ?? []).length > 0) {
      openItem(id)
      return
    }

    addLine(item, 1, defaultChoices(item), '')
  }

  /**
   * The minus button.
   *
   * Takes one off the most recently added line of that dish rather than the
   * first, so pressing plus and then minus undoes what was just done instead
   * of quietly editing a different line configured some other way.
   */
  function removeOne(id: number): void {
    const index = lastLineFor(id)
    const line = page.cart()[index]

    if (!line)
      return

    if (line.quantity > 1)
      setLineQuantity(index, line.quantity - 1)
    else
      removeLine(index)
  }

  /** The menu count includes every variant, but both buttons adjust only the last one. */
  function menuQuantityName(id: number): string {
    const line = page.cart()[lastLineFor(id)]
    return line ? basketLineName(line) : itemById(id)?.name ?? ''
  }

  function lastLineFor(id: number): number {
    const lines = page.cart()

    for (let index = lines.length - 1; index >= 0; index--) {
      if (lines[index]!.productId === Number(id))
        return index
    }

    return -1
  }

  /* ------------------------------------------------------------ the basket -- */

  /** Put a line in the basket. See `basketLine` for what a line carries. */
  function addLine(item: any, quantity: number, choices: Record<number, number[]>, note: string): void {
    const line = basketLine(item, quantity, choices, note)
    editCart([...page.cart(), { ...line, rowKey: `basket:${++nextRow}` }])
  }

  function setLineQuantity(index: number, quantity: number): void {
    const line = page.cart()[index]
    if (!line || (quantity > line.quantity && !itemCanBeAdded(line.productId)))
      return
    if (quantity < 1) {
      removeLine(index)
      return
    }

    editCart(page.cart().map((line: any, position: number) =>
      position === index ? { ...line, quantity: Math.min(MAX_LINE_QUANTITY, quantity) } : line))
  }

  function setLineNote(index: number, note: string): void {
    if (!page.checkout().placing && !page.checkout().attemptPending) {
      setCart(page.cart().map((line: any, position: number) =>
        position === index ? { ...line, notes: note.slice(0, 300) } : line))
    }
  }

  function removeLine(index: number): void {
    editCart(page.cart().filter((_: any, position: number) => position !== index))
  }

  function clearCart(): void {
    editCart([])
  }

  function openCart(): void {
    page.placed.set(null)
    setFlow({ step: 'cart', sheet: '' })
    page.cartOpen.set(true)
    if (!page.checkout().placing && !page.checkout().attemptPending)
      void reloadCheckoutTimes()
  }

  function closeCart(): void {
    // A review left running behind a closed drawer would place an order nobody
    // is looking at.
    setFlow({ sheet: '', step: page.flow().step === 'review' ? 'checkout' : page.flow().step })
    page.cartOpen.set(false)
    page.placed.set(null)
  }

  /** What one line costs, for the row in the basket. */
  function linePrice(line: any): string {
    return price(lineCents(line))
  }

  /**
   * The basket's lines added up, for the step before there is a quote.
   *
   * A sum of the row prices above it and nothing more: no fee, no tax. The
   * moment a quote exists the checkout shows the server's figures instead.
   */
  function cartSubtotal(): string {
    return price(page.cart().reduce((sum: number, line: any) => sum + lineCents(line), 0))
  }

  function lineCents(line: any): number {
    return basketLineCents(itemById(line.productId), line)
  }

  function itemCanBeAdded(id: number): boolean {
    const item = itemById(id)
    const draft = page.checkout()
    return Boolean(!state.basketStore?.frozen?.() && item && item.availableAtMenuTime !== false
      && (!item.timed || (!draft.menuTimingLoading && !draft.menuTimingFailed)))
  }

  function unavailableItemInCart(): boolean {
    return page.cart().some((line: any) => itemById(line.productId)?.availableAtMenuTime === false)
  }

  /* ---------------------------------------------------------- the checkout -- */

  function setFulfilment(value: CheckoutState['fulfilment']): void {
    // A tip here is the courier's. Nobody carries a pickup, so it has no owner.
    page.checkout.set({ ...page.checkout(), fulfilment: value, ...(value === 'delivery' ? {} : { tipCents: 0, tipPercent: 0, speed: 'standard' }) })
    if (!tableOrder && !state.basketStore?.active() && page.cart().length && !page.checkout().attemptPending)
      remember(page.cart())
    refreshQuote()
  }

  function fulfilmentChoices(): Array<{ value: string, label: string }> {
    const business = page.menu()?.business ?? null

    if (!business)
      return []

    return [
      !tableOrder && business.offersDelivery ? { value: 'delivery', label: say('order.delivery', 'Delivery') } : null,
      !tableOrder && business.offersPickup ? { value: 'pickup', label: say('order.pickup', 'Pickup') } : null,
      tableOrder && business.offersDineIn ? { value: 'dine_in', label: say('order.dine_in', 'Dine in') } : null,
    ].filter(Boolean) as Array<{ value: CheckoutState['fulfilment'], label: string }>
  }

  function syncFromStorage(changedKey?: string | null): void {
    if ((changedKey && changedKey !== cartKey()) || state.disposed || state.basketStore?.active() || page.checkout().placing || page.checkout().attemptPending)
      return
    restoreCart(true)
  }

  /* ------------------------------------------------------------- wording -- */

  /** "1 item", "4 items". */
  function itemsLabel(count: number): string {
    return (count === 1 ? say('checkout.items_one', '{count} item') : say('checkout.items_other', '{count} items'))
      .replace('{count}', String(count))
  }

  function dropoffLabel(option: string): string {
    return option === 'hand' ? say('checkout.dropoff_hand', 'Hand it to me') : say('checkout.dropoff_door', 'Leave at my door')
  }

  return {
    cartKey,
    useBasketStore,
    basketFrom,
    basketSize,
    remember,
    forget,
    setCart,
    editCart,
    storedBasket,
    relineFrom,
    restoreCart,
    restorePending,
    releasePending,
    qtyOf,
    addOne,
    removeOne,
    lastLineFor,
    menuQuantityName,
    addLine,
    setLineQuantity,
    setLineNote,
    removeLine,
    clearCart,
    openCart,
    closeCart,
    linePrice,
    cartSubtotal,
    lineCents,
    itemCanBeAdded,
    unavailableItemInCart,
    setFulfilment,
    fulfilmentChoices,
    syncFromStorage,
    itemsLabel,
    dropoffLabel,
  }
}

export type CartBasket = ReturnType<typeof cartBasket>
