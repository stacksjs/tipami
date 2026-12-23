import type { startAndroidDevice } from '../android-device'
import type { AcceptanceLocale } from './locales'
import type { buyerSchedule } from './demo-kitchen'
import { strict as assert } from 'node:assert'
import { orderDayLabel, orderSlotLabel } from '../../../app/Shared/order-time'
import { androidTapTarget } from '../android-horizontal-scroll'
import { city, confirmation, dish, restaurant, slug, street } from './demo-kitchen'
import { acceptanceCopy } from './locales'

/** Take the Android app from the demo kitchen's page to the last look before placing. */
export async function reviewBuyerCheckout(
  device: Awaited<ReturnType<typeof startAndroidDevice>>,
  fulfilment: 'pickup' | 'delivery',
  { date, slot, timeZone }: Awaited<ReturnType<typeof buyerSchedule>>,
  options: { note?: string, locale?: AcceptanceLocale, includeAddons?: boolean } = {},
) {
  const { note, locale = 'en', includeAddons = false } = options
  const copy = acceptanceCopy(locale)
  await device.open(`places/${slug}`)
  await device.visible('native-place-scroll')
  await device.visible(restaurant)
  const search = await device.visible('native-menu-search', 'down')
  if (search.text !== dish)
    await device.enterText('native-menu-search', dish)
  await device.visible(dish, 'down')
  await device.press(copy.t('cart.add'), 'down')
  await device.press('native-dish-add-cta')
  await device.press('native-review-checkout')
  // The demo kitchen sells more than one dish, so the basket offers add-ons first.
  const density = await device.adb('shell', 'wm', 'density')
  if (includeAddons) {
    const selected = new Set<string>()
    const tappable = androidTapTarget(density, 36)
    while (selected.size < 5) {
      const addon = await device.visible(/^native-addon-add-\d+$/, 'down', true, undefined,
        node => tappable(node) && !selected.has(node['resource-id']!), 'native-place-addons')
      await device.tapNode(addon)
      selected.add(addon['resource-id']!)
    }
  }
  await device.press('native-addons-continue')
  await device.visible('native-checkout-scroll')
  await device.press(copy.t('order.' + fulfilment), 'down')

  if (fulfilment === 'delivery') {
    await device.press(copy.t('native.checkout.other_address'), 'down')
    await device.visible('native-address-street', 'down')
    await device.enterText('native-address-street', street)
    await device.enterText('native-address-city', city)
    await device.press(copy.t('checkout.address_check'), 'down')
    await device.visible(confirmation, 'up')
  }

  const scheduleId = 'native-checkout-time-schedule'
  const dayId = `native-schedule-day-${date}`
  const slotId = `native-schedule-slot-${slot}`
  const selected = (node: Record<string, string>) => node.selected === 'true'
  const card = await device.visible(scheduleId, 'down', true)
  assert.ok(card['content-desc']?.startsWith(copy.t('checkout.schedule') + ', '), 'Schedule announces its time on the card')
  const before = await device.adb('shell', 'pidof', card.package!)
  let stage = 'day'
  let saveBounds: string | undefined
  let saveTap: Awaited<ReturnType<typeof device.tapNode>> | undefined
  const tap = await device.tapNode(card)
  try {
    await device.visible('native-schedule-sheet')
    const day = await device.visibleInHorizontalRow(dayId, 'native-schedule-days', 'end')
    assert.equal(day['content-desc'], orderDayLabel(slot, timeZone, locale))
    await device.tapNode(day)
    await device.visible(dayId, undefined, true, undefined, selected)
    stage = 'slot'
    const choice = await device.visible(slotId, 'down', true, undefined, undefined, 'native-schedule-slots')
    assert.equal(choice['content-desc']?.replace(/\s+/g, ' ').trim(), orderSlotLabel(slot, timeZone, locale).replace(/\s+/g, ' ').trim())
    await device.tapNode(choice)
    await device.visible(slotId, undefined, true, undefined, selected)
    stage = 'save'
    const save = await device.visible('native-schedule-save', 'down', true)
    saveBounds = save.bounds
    saveTap = await device.tapNode(save)
    stage = 'selected card'
    await device.visible(scheduleId, 'up', true, undefined, selected)
    stage = 'address confirmation'
    if (fulfilment === 'delivery')
      await device.visible(confirmation, 'up')
  }
  catch (error) {
    const after = await device.adb('shell', 'pidof', card.package!).catch(() => '')
    const nodes = await device.uiNodes()
    const ids = nodes.map(node => node['resource-id'])
    console.error('Schedule selection failed', {
      process: !after ? 'stopped' : before === after ? 'same' : 'restarted',
      stage, cardBounds: card.bounds, tap, saveBounds, saveTap,
      saveEnabled: nodes.find(node => node['resource-id'] === 'native-schedule-save')?.enabled,
      slotSelected: nodes.some(node => node['resource-id'] === slotId && selected(node)),
      cardSelected: nodes.some(node => node['resource-id'] === scheduleId && selected(node)),
      checkoutVisible: ids.includes('native-checkout-scroll'),
      sheetVisible: ids.includes('native-schedule-sheet'),
      dayVisible: ids.includes(dayId),
      confirmationVisible: nodes.some(node => node.text === confirmation),
    })
    throw error
  }
  if (note) {
    await device.visible('native-order-note', 'down')
    await device.enterText('native-order-note', note)
  }
  await device.press('native-quote-order', 'down')
  await device.visible(copy.t('native.checkout.review_title'), 'up')

  // Keep the same bounds for the visibility check and tap. A clipped edge is not a usable action.
  const tappable = androidTapTarget(density, 44)
  return async (action: 'order' | 'confirm' | 'back') => {
    const button = await device.visible('native-place-' + action, 'down', true, undefined, tappable, 'native-checkout-scroll')
    await device.tapNode(button)
    if (action === 'order') {
      await device.visible('native-place-notice')
      // The six-dish review fits this emulator. The app must reveal the confirmation
      // after every opening, before the driver makes another gesture.
      if (includeAddons)
        await device.visible('native-place-confirm', undefined, true, undefined, tappable)
    }
  }
}
