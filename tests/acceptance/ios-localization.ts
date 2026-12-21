import type { Database } from 'bun:sqlite'
import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { AcceptanceLocale } from './support/locales'
import { strict as assert } from 'node:assert'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { nativeMoney } from '../../resources/functions/native-api'
import { orderDayLabel, orderSlotLabel } from '../../app/Shared/order-time'
import { acceptanceCopy, acceptanceLocales } from './support/locales'
import { buyerSchedule, dish, restaurant, slug } from './support/demo-kitchen'
import { openIosDestination } from './support/ios-navigation'

export async function prepareIosLocalization(database: Database, origin: string, languages: readonly AcceptanceLocale[] = acceptanceLocales) {
  const schedule = await buyerSchedule(origin)
  const dayControl = `native-schedule-day-${schedule.date}`
  const slotControl = `native-schedule-slot-${schedule.slot}`
  const orders: Array<{ locale: string, id: number, code: string, totalCents: number, scheduledFor: string }> = []
  let placementRequests = 0
  let guestSession: 'available' | 'offline' | 'refused' = 'available'
  let unsentReads = 0
  const reopened = new Set<number>()
  let resuming: number | undefined
  let interruptedOrder: number | undefined
  let recoveredOrder: number | undefined
  const tracked = new Set<number>()
  const inHistory = new Set<number>()
  const steps: SimulatorStep[] = []
  let locale: AcceptanceLocale = 'en'

  for (const [index, language] of languages.entries()) {
    const current = acceptanceCopy(locale)
    const copy = acceptanceCopy(language)
    if (language !== locale) {
      const option: typeof nativeLanguageOptions[number] | undefined = nativeLanguageOptions.find(entry => entry.code === language)
      assert(option)
      steps.push(
        ...openIosDestination(current.t('nav.account'), index === 0),
        { command: 'expectid', text: 'native-account-scroll' },
        { command: 'scrollto', text: `native-language-${language}` },
        { command: 'tapexact', text: option.label },
        { command: 'expectexact', text: copy.t('native.account.language_selected', { language: option.label }), seconds: 20 },
        { command: 'labelid', id: `native-language-${language}`, text: copy.t('native.account.language_selected', { language: option.label }) },
      )
    }
    locale = language
    const viewBasket = copy.t('native.basket.view', { count: 1 })
    steps.push(
      { command: 'openurl', url: `tipami://places/${slug}` },
      { command: 'expectid', text: 'native-place-scroll', seconds: 40 },
      { command: 'expectexact', text: restaurant, seconds: 30 },
      { command: 'scrollto', text: 'native-menu-search' },
      { command: 'iftext', text: 'Clear text', step: { command: 'tapexact', text: 'Clear text' } },
      { command: 'typeid', id: 'native-menu-search', text: dish },
      { command: 'valueid', id: 'native-menu-search', text: dish },
      { command: 'return' },
      { command: 'expectexact', text: dish, seconds: 25 },
      { command: 'scrollto', text: copy.t('cart.add') },
      { command: 'tapexact', text: copy.t('cart.add') },
      { command: 'labelid', id: 'native-dish-add-cta', text: copy.t('native.basket.add') },
      { command: 'tapid', text: 'native-dish-add-cta' },
      // A failed assertion retains the accessibility tree, including offscreen controls.
      { command: 'expectexact', text: viewBasket, seconds: 10 },
      { command: 'labelid', id: 'native-review-checkout', text: viewBasket },
      { command: 'tapexact', text: viewBasket },
      { command: 'expectid', text: 'native-place-addons', seconds: 15 },
      { command: 'tapexact', text: copy.t('checkout.no_thanks') },
      { command: 'expectid', text: 'native-checkout-scroll', seconds: 35 },
      { command: 'expectid', text: 'native-checkout-fulfilment-pickup', seconds: 25 },
      { command: 'labelid', id: 'native-checkout-fulfilment-pickup', text: copy.t('order.pickup') },
      { command: 'tapid', text: 'native-checkout-fulfilment-pickup' },
      { command: 'scrollto', text: 'native-checkout-time-schedule' },
      { command: 'expect', text: copy.t('checkout.schedule') + ', ' },
      { command: 'tapid', text: 'native-checkout-time-schedule' },
      { command: 'expectid', text: dayControl },
      { command: 'labelid', id: dayControl, text: orderDayLabel(schedule.slot, schedule.timeZone, language) },
      { command: 'tapid', text: dayControl },
      { command: 'expectid', text: slotControl, seconds: 10 },
      { command: 'scrollto', text: slotControl },
      { command: 'labelid', id: slotControl, text: orderSlotLabel(schedule.slot, schedule.timeZone, language) },
      { command: 'tapid', text: slotControl },
      { command: 'tapid', text: 'native-schedule-save' },
      { command: 'scrollto', text: copy.t('native.checkout.review_total') },
      { command: 'tapexact', text: copy.t('native.checkout.review_total') },
      { command: 'expectexact', text: copy.t('native.checkout.review_title'), seconds: 35 },
      { command: 'scrollto', text: copy.t('order.place_order') },
    )
    const review: SimulatorStep[] = [
      { command: 'tapexact', text: copy.t('order.place_order') },
      { command: 'scrollto', text: 'native-place-confirm' },
      { command: 'labelid', id: 'native-place-confirm', text: copy.t('checkout.confirm_order') },
    ]
    const confirm: SimulatorStep[] = [...review, { command: 'tapid', text: 'native-place-confirm' }]
    if (language === 'en') {
      steps.push(
        ...review,
        { command: 'background', seconds: 6 },
        { command: 'expectid', text: 'native-checkout-scroll', seconds: 15 },
        { command: 'scrollto', text: copy.t('order.place_order') },
      )
    }
    if (language === 'nl') {
      // Lose the security request before dispatch, in contrast to the lost German receipt.
      steps.push(
        { command: 'exec', name: 'interrupt-guest-session' },
        ...confirm,
        { command: 'expectexact', text: copy.t('native.checkout.not_sent'), seconds: 35 },
        { command: 'labelid', id: 'native-checkout-error', text: copy.t('native.checkout.not_sent') },
        { command: 'absent', text: copy.t('native.checkout.check_order') },
        { command: 'scrollto', text: copy.t('native.checkout.review_total') },
        { command: 'tapexact', text: copy.t('native.checkout.review_total') },
        { command: 'expectexact', text: copy.t('native.checkout.review_title'), seconds: 35 },
        { command: 'scrollto', text: copy.t('order.place_order') },
      )
    }
    steps.push(
      ...confirm,
      { command: 'expectexact', text: copy.t('status.pending'), seconds: 40 },
      { command: 'terminate' },
      { command: 'launch' },
      { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
      { command: 'tapid', text: 'craft-tab-accessory' },
      { command: 'expectid', text: 'native-carts-scroll', seconds: 30 },
      { command: 'expectexact', text: copy.t('checkout.order_placed'), seconds: 30 },
      { command: 'absentid', text: 'native-cart-remove-' + slug },
      { command: 'labelid', id: 'native-cart-view-' + slug, text: copy.t('native.orders.receipt') },
      { command: 'shot', name: 'receipt-return-' + language },
      { command: 'exec', name: 'reopen-placed-receipt' },
      { command: 'tapid', text: 'native-cart-view-' + slug },
      { command: 'expectexact', text: copy.t('status.pending'), seconds: 40 },
      { command: 'scrollto', text: 'native-checkout-track-order' },
      { command: 'labelid', id: 'native-checkout-track-order', text: copy.t('tracking.track_order') },
      { command: 'tapid', text: 'native-checkout-track-order' },
      { command: 'expectid', text: 'native-track-scroll', seconds: 40 },
      { command: 'expectexact', text: copy.t('status.pending'), seconds: 30 },
      { command: 'expectexact', text: copy.t('native.tracking.items'), seconds: 30 },
      { command: 'shot', name: `localized-pickup-${language}` },
      { command: 'tab', text: copy.t('nav.orders') },
      { command: 'expectid', text: 'native-orders-scroll', seconds: 35 },
      { command: 'expectexact', text: restaurant, seconds: 30 },
    )
  }
  if (locale !== 'en') {
    steps.push(
      { command: 'tab', text: acceptanceCopy(locale).t('nav.account') },
      { command: 'expectid', text: 'native-account-scroll' },
      { command: 'scrollto', text: 'native-language-en' },
      { command: 'tapexact', text: 'English' },
      { command: 'expectexact', text: acceptanceCopy('en').t('native.account.language_selected', { language: 'English' }), seconds: 20 },
      { command: 'labelid', id: 'native-language-en', text: acceptanceCopy('en').t('native.account.language_selected', { language: 'English' }) },
    )
  }

  const noMatch = 'NoFixtureDishZ94'
  const menuLink = (name: string) => `tipami://places/${slug}?dish=${encodeURIComponent(name)}`
  steps.push(
    { command: 'openurl', url: menuLink(noMatch) },
    { command: 'expectid', text: 'native-menu-search', seconds: 35 },
    { command: 'valueid', id: 'native-menu-search', text: noMatch },
    { command: 'expectexact', text: acceptanceCopy('en').t('native.basket.search_empty'), seconds: 15 },
    { command: 'openurl', url: menuLink(dish) },
    { command: 'valueid', id: 'native-menu-search', text: dish },
    { command: 'expectexact', text: dish, seconds: 20 },
  )

  return {
    steps,
    reopenReceipt() {
      const order = orders.at(-1)
      assert(order && !resuming && !reopened.has(order.id), 'Reopen only the latest confirmed order')
      resuming = order.id
    },
    interruptGuestSession() {
      assert.equal(guestSession, 'available')
      guestSession = 'offline'
    },
    refuse(path: string, method: string) {
      if (guestSession !== 'offline' || method !== 'GET' || path !== '/api/csrf')
        return false
      guestSession = 'refused'
      return true
    },
    async observe(path: string, method: string, headers: Headers, response: Response) {
      const lookup = method === 'GET' && path.startsWith('/api/checkout/attempts/')
      const language = headers.get('accept-language')
      if (lookup && language === 'nl' && !orders.some(order => order.locale === language)) {
        unsentReads++
        assert.fail('An unsent order must not trigger receipt recovery')
      }
      const placing = method === 'POST' && path === '/api/orders'
      if (placing)
        placementRequests++
      if (!response.ok)
        return
      if (placing && response.status === 201) {
        const order = (await response.clone().json()).data
        orders.push({
          locale: headers.get('accept-language') ?? '',
          id: order.orderId,
          code: order.trackingToken,
          totalCents: order.pricing.totalCents,
          scheduledFor: order.scheduledFor,
        })
        if (headers.get('accept-language') === 'de') {
          interruptedOrder = order.orderId
          return new Response(null, { status: 502 })
        }
      }
      if (lookup) {
        const { data } = await response.clone().json()
        if (resuming) {
          const order = orders.find(entry => entry.id === resuming)
          assert(order && language === order.locale && data.receipt?.orderId === order.id && data.receipt.trackingToken === order.code, 'Carts reopened the original receipt in the selected language')
          reopened.add(order.id)
          resuming = undefined
        }
        else if (language === 'de')
          recoveredOrder = data.receipt?.orderId
      }
      if (method === 'GET' && path.startsWith('/api/orders/track/')) {
        const order = orders.find(order => path === '/api/orders/track/' + order.code)
        if (order && headers.get('accept-language') === order.locale) {
          const body = (await response.clone().json()).data
          if (body?.currency === 'eur' && body.timeZone === schedule.timeZone && body.totalCents === order.totalCents)
            tracked.add(order.id)
        }
      }
      if (method === 'GET' && path === '/api/orders/mine') {
        const order = orders.find(order => headers.get('accept-language') === order.locale)
        if (order) {
          const { data } = await response.clone().json()
          if (data.some((row: { id: number, currency: string, scheduledFor: string }) => row.id === order.id
            && row.currency === 'eur' && row.scheduledFor === order.scheduledFor))
            inHistory.add(order.id)
        }
      }
    },
    verify() {
      assert.equal(placementRequests, languages.length, 'Place exactly one request per selected language, including after backgrounding')
      assert.deepEqual(orders.map(order => order.locale), [...languages], 'Place one installed pickup in each selected language')
      if (languages.includes('nl')) {
        assert.equal(guestSession, 'refused', 'The relay refused the guest session before order placement')
        assert.equal(unsentReads, 0, 'An unsent order must not trigger receipt recovery')
      }
      if (languages.includes('de')) {
        assert(interruptedOrder, 'The relay lost the successful German placement response')
        assert.equal(recoveredOrder, interruptedOrder, 'The German receipt comes from the authorized lookup for the committed order')
      }
      for (const order of orders) {
        const stored = database.query<{ currency: string, total_amount: number, scheduled_for: string }, [number]>(
          'SELECT currency, total_amount, scheduled_for FROM orders WHERE id = ?',
        ).get(order.id)
        assert(reopened.has(order.id), 'Carts opened the placed receipt after restarting the app')
        assert(stored && tracked.has(order.id), 'The app tracked the same receipt it placed')
        assert(inHistory.has(order.id), 'Order history returned the same scheduled receipt in the selected language')
        assert.equal(stored.currency, 'eur')
        assert.equal(stored.total_amount, order.totalCents)
        assert.equal(stored.scheduled_for, schedule.slot)
        assert.equal(order.scheduledFor, schedule.slot)
      }
      return orders.map(({ locale, id, totalCents, scheduledFor }) => ({
        locale, orderId: id, currency: 'eur', timeZone: schedule.timeZone, scheduledFor, total: nativeMoney(totalCents, '€', locale),
        reopenedFromCarts: reopened.has(id),
        recoveredAfterInterruptedReply: recoveredOrder === id,
      }))
    },
  }
}
