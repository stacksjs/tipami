import type { OrderTimes } from '../../../app/Actions/Order/order-times'
import { arrivalWindow, firstEstimateMinutes } from '@stacksjs/commerce/arrival'
import { calculateDistanceDeliveryFee as deliveryFee } from '@stacksjs/commerce/marketplace-pricing'
import { clockLabel, dayChip, orderDayLabel, orderSlotLabel, timeWindowLabel } from '../../../app/Shared/order-time'
import { pageLocale, say } from '../../functions/i18n'
import type { CartCore, CartLinks } from './core'
import { PRIORITY_FEE_CENTS } from './core'

/**
 * When the order is for: the times the kitchen offers, the schedule sheet, and the speed cards.
 *
 * Part of `cartHandlers` (resources/functions/cart.ts), which builds every
 * part over one page and joins them. What this part needs from the others it
 * reaches through `links`, at call time, so the parts can call each other in
 * any direction without a load order.
 */
export function cartTiming(core: CartCore, links: CartLinks) {
  const { page, slug, tableOrder, setMenu, patch, price, setFlow, carried, state } = core
  const basketSize: CartLinks['basketSize'] = (...args) => links.basketSize(...args)
  const openSheet: CartLinks['openSheet'] = (...args) => links.openSheet(...args)
  const refreshQuote: CartLinks['refreshQuote'] = (...args) => links.refreshQuote(...args)
  const remember: CartLinks['remember'] = (...args) => links.remember(...args)
  let menuTimeVersion = 0
  let orderTimesRequest: Promise<void> | null = null

  function hasTimedItems(): boolean {
    return page.menu()?.sections.some((section: any) => section.items.some((item: any) => item.timed)) ?? false
  }

  function menuCanSchedule(): boolean {
    const business = page.menu()?.business
    return Boolean(!tableOrder && business && !(business.marketPaused ?? business.ordersPaused)
      && (business.offersPickup || business.offersDelivery) && hasTimedItems())
  }

  async function refreshMenuTime(force = false): Promise<void> {
    if (!force && !hasTimedItems())
      return

    const version = ++menuTimeVersion
    const scheduledFor = page.checkout().scheduledFor
    const query = '?' + new URLSearchParams(scheduledFor ? { scheduledFor, locale: pageLocale() } : { locale: pageLocale() })
    patch(page.checkout, 'menuTimingLoading', true)
    try {
      const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/menu${query}`, { signal: AbortSignal.timeout(15_000) })
      if (!response.ok)
        throw new Error('Menu availability failed')

      const { data } = await response.json()
      if (version === menuTimeVersion) {
        setMenu(data)
        patch(page.checkout, 'menuTimingFailed', false)
      }
    }
    catch {
      if (version === menuTimeVersion)
        patch(page.checkout, 'menuTimingFailed', true)
    }
    finally {
      if (version === menuTimeVersion)
        patch(page.checkout, 'menuTimingLoading', false)
    }
  }

  async function updateMenuAndQuote(): Promise<void> {
    page.quote.set(null)
    await refreshMenuTime()
    void refreshQuote()
  }

  function setOrderDay(day: string): void {
    page.checkout.set({ ...page.checkout(), orderDay: day, scheduledFor: '', timeError: '' })
    remember(page.cart())
    void updateMenuAndQuote()
  }

  function setOrderTime(slot: string): void {
    page.checkout.set({ ...page.checkout(), scheduledFor: slot, timeError: '' })
    remember(page.cart())
    void updateMenuAndQuote()
  }

  function orderDays(): Array<{ value: string, label: string }> {
    const times: OrderTimes | null = page.checkout().orderTimes
    return times?.days.map(day => ({ value: day.date, label: orderDayLabel(day.slots[0]!, times.timeZone) })) ?? []
  }

  function orderSlots(): Array<{ value: string, label: string }> {
    const { orderTimes, orderDay } = page.checkout() as { orderTimes: OrderTimes | null, orderDay: string }
    const day = orderTimes?.days.find(day => day.date === orderDay)
    return day?.slots.map(slot => ({ value: slot, label: orderSlotLabel(slot, orderTimes!.timeZone) })) ?? []
  }

  async function fetchOrderTimes(): Promise<void> {
    patch(page.checkout, 'timingLoading', true)
    try {
      const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/order-times`, { signal: AbortSignal.timeout(15_000) })
      if (!response.ok)
        throw new Error('Order times failed')

      const { data }: { data: OrderTimes | null } = await response.json()
      const draft = page.checkout()
      if (!data && draft.scheduledFor)
        throw new Error('Cannot verify the selected order time')

      state.orderTimesLoaded = true
      const selectedDay = data?.days.find(day => day.date === draft.orderDay || day.slots.includes(draft.scheduledFor))
      const orderDay = selectedDay?.date ?? (data?.state === 'closed' ? data.days[0]?.date ?? '' : '')
      const scheduledFor = selectedDay?.slots.includes(draft.scheduledFor) ? draft.scheduledFor : ''
      // Ask the buyer to choose again if their selected slot has expired.
      const timeError = draft.scheduledFor && !scheduledFor
        ? say('checkout.order_time_unavailable', 'That order time is unavailable. Choose another time.')
        : draft.timeError
      page.checkout.set({ ...draft, orderTimes: data, orderDay, scheduledFor, timeError, timingFailed: false })
      if ((draft.scheduledFor && !scheduledFor) || (data?.state === 'closed' && !scheduledFor))
        page.quote.set(null)
      if (draft.scheduledFor !== scheduledFor)
        await refreshMenuTime()
    }
    catch {
      patch(page.checkout, 'timingFailed', true)
      page.quote.set(null)
    }
    finally {
      patch(page.checkout, 'timingLoading', false)
    }
  }

  async function refreshOrderTimes(): Promise<void> {
    if (!tableOrder) {
      orderTimesRequest ??= fetchOrderTimes().finally(() => { orderTimesRequest = null })
      await orderTimesRequest
    }
  }

  async function reloadCheckoutTimes(): Promise<void> {
    // Group seam: the host's own basket may be empty while the order is not.
    if (basketSize() === 0) {
      await refreshOrderTimes()
      await refreshMenuTime()
      return
    }
    await refreshQuote(true)
  }

  /* ------------------------------------------------------------- the times -- */

  function translatedDay(relative: 'today' | 'tomorrow' | null, weekday: string): string {
    if (relative === 'today')
      return say('checkout.today', 'Today')
    if (relative === 'tomorrow')
      return say('checkout.tomorrow', 'Tomorrow')
    return weekday
  }

  /** The days that can be chosen, as chips: "Today / Nov 29", "Tue / Dec 1". */
  function scheduleDays(): Array<{ value: string, title: string, date: string }> {
    const times: OrderTimes | null = page.checkout().orderTimes
    return times?.days.map((day) => {
      const chip = dayChip(day.slots[0]!, times.timeZone)
      return { value: day.date, title: translatedDay(chip.relative, chip.weekday), date: chip.date }
    }) ?? []
  }

  function windowEnd(slot: string): string {
    return new Date(new Date(slot).valueOf() + 30 * 60_000).toISOString()
  }

  /** The half-hour windows of the day being looked at, one starting at each open slot. */
  function scheduleWindows(): Array<{ value: string, label: string }> {
    const times: OrderTimes | null = page.checkout().orderTimes
    const day = times?.days.find(day => day.date === page.flow().draftDay)
    return day?.slots.map(slot => ({ value: slot, label: timeWindowLabel(slot, windowEnd(slot), times!.timeZone) })) ?? []
  }

  function pickScheduleDay(date: string): void {
    const times: OrderTimes | null = page.checkout().orderTimes
    setFlow({ draftDay: date, draftSlot: times?.days.find(day => day.date === date)?.slots[0] ?? '' })
  }

  function scheduledLabel(slot: string): string {
    const times: OrderTimes | null = page.checkout().orderTimes
    if (!times || !slot)
      return ''
    const chip = dayChip(slot, times.timeZone)
    return `${translatedDay(chip.relative, `${chip.weekday} ${chip.date}`)}, ${timeWindowLabel(slot, windowEnd(slot), times.timeZone)}`
  }

  /** The line above the Schedule button: the window about to be chosen. */
  function scheduleSummary(): string {
    return scheduledLabel(page.flow().draftSlot)
  }

  /** As soon as possible, at the usual pace or with a courier who goes straight there. */
  function chooseSpeed(speed: 'standard' | 'priority'): void {
    const draft = page.checkout()
    if (draft.placing || draft.orderTimes?.state === 'closed')
      return
    page.checkout.set({ ...draft, speed: carried() ? speed : 'standard', orderDay: '', scheduledFor: '', timeError: '' })
    remember(page.cart())
    void updateMenuAndQuote()
  }

  /**
   * When an order placed now would arrive, as the first estimate would have it.
   *
   * The same rule the server applies when it writes the order, so the window a
   * buyer picks and the one their tracking page opens on are the same window.
   */
  function soonLabel(speed: 'standard' | 'priority'): string {
    const business = page.menu()?.business
    const times: OrderTimes | null = page.checkout().orderTimes
    if (!business || !times)
      return ''

    const window = arrivalWindow({
      orderType: carried() ? 'DELIVERY' : 'PICKUP',
      placedAt: new Date().toISOString(),
      estimatedMinutes: firstEstimateMinutes(Number(business.prepTimeMinutes ?? 0) || 20, page.checkout().fulfilment, speed),
      scheduledFor: null,
      etaAt: null,
    })
    return window ? timeWindowLabel(window.earliest, window.latest, times.timeZone) : ''
  }

  /**
   * The ways to say when: now, now and direct, or at a chosen time.
   *
   * A closed kitchen offers only the last, and delivery is the only thing a
   * priority courier can make faster.
   */
  function timeCards(): Array<{ kind: 'priority' | 'standard' | 'schedule', title: string, detail: string, extra: string, fee: string, selected: boolean }> {
    const draft = page.checkout()
    const times: OrderTimes | null = draft.orderTimes
    if (!times)
      return []

    const open = times.state !== 'closed'
    const scheduled = Boolean(draft.scheduledFor)
    const cards: ReturnType<typeof timeCards> = []

    if (open && carried()) {
      cards.push({
        kind: 'priority',
        title: soonLabel('priority'),
        detail: say('checkout.priority', 'Priority'),
        extra: say('checkout.priority_detail', 'Direct to you'),
        fee: `+${price(PRIORITY_FEE_CENTS)}`,
        selected: !scheduled && !draft.timeError && draft.speed === 'priority',
      })
    }
    if (open) {
      cards.push({
        kind: 'standard',
        title: soonLabel('standard'),
        detail: say('checkout.standard', 'Standard'),
        extra: '',
        fee: '',
        selected: !scheduled && !draft.timeError && draft.speed !== 'priority',
      })
    }
    if (times.days.length > 0) {
      cards.push({
        kind: 'schedule',
        title: say('checkout.schedule', 'Schedule'),
        detail: scheduled
          ? scheduledLabel(draft.scheduledFor)
          : say('checkout.earliest', 'Earliest: {time}').replace('{time}', clockLabel(times.days[0]!.slots[0]!, times.timeZone)),
        extra: '',
        fee: '',
        selected: scheduled,
      })
    }

    return cards
  }

  function chooseTime(kind: 'priority' | 'standard' | 'schedule'): void {
    if (kind === 'schedule')
      openSheet('schedule')
    else
      chooseSpeed(kind)
  }

  /**
   * What a buyer wants to know before they start choosing: what delivery
   * costs at least, how soon it could be here, and whether there is a minimum.
   *
   * Said on the menu, above the dishes, so nobody fills a basket to find out.
   * The fee is "from" because the rest of it is the distance, which is not
   * known until there is an address.
   */
  function orderFacts(): Array<{ value: string, label: string }> {
    const business = page.menu()?.business
    const times: OrderTimes | null = page.checkout().orderTimes
    if (!business || tableOrder)
      return []

    const facts: Array<{ value: string, label: string }> = []
    const delivered = carried()

    if (delivered)
      facts.push({ value: say('checkout.fee_from', 'from {amount}').replace('{amount}', price(deliveryFee(0))), label: say('order.delivery_fee', 'Delivery') })

    if (times?.state !== 'closed' && times) {
      facts.push({ value: soonLabel('standard'), label: delivered ? say('checkout.earliest_arrival', 'Earliest arrival') : say('checkout.earliest_pickup', 'Earliest pickup') })
    }
    else if (times?.days.length) {
      const first = times.days[0]!.slots[0]!
      const chip = dayChip(first, times.timeZone)
      facts.push({ value: `${translatedDay(chip.relative, chip.weekday)} ${clockLabel(first, times.timeZone)}`, label: say('checkout.opens_for_orders', 'Next order time') })
    }

    if (delivered && Number(business.minimumOrderCents) > 0)
      facts.push({ value: price(Number(business.minimumOrderCents)), label: say('checkout.minimum_order', 'Minimum order') })

    return facts
  }

  /** The chosen time in a few words, beside the heading. */
  function timeLabel(): string {
    const draft = page.checkout()
    if (draft.orderTimes?.state === 'closed' && !draft.orderTimes.days.length)
      return ''
    if (draft.timeError || (draft.orderTimes?.state === 'closed' && !draft.scheduledFor))
      return say('checkout.choose_order_time', 'Choose a time')
    if (draft.scheduledFor)
      return scheduledLabel(draft.scheduledFor)
    return soonLabel(draft.speed === 'priority' && carried() ? 'priority' : 'standard')
  }

  return {
    hasTimedItems,
    menuCanSchedule,
    refreshMenuTime,
    updateMenuAndQuote,
    setOrderDay,
    setOrderTime,
    orderDays,
    orderSlots,
    fetchOrderTimes,
    refreshOrderTimes,
    reloadCheckoutTimes,
    translatedDay,
    scheduleDays,
    windowEnd,
    scheduleWindows,
    pickScheduleDay,
    scheduledLabel,
    scheduleSummary,
    chooseSpeed,
    soonLabel,
    timeCards,
    chooseTime,
    orderFacts,
    timeLabel,
  }
}

export type CartTiming = ReturnType<typeof cartTiming>
