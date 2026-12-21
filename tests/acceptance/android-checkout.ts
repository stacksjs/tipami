import type { CheckoutAttemptView } from '../../app/Actions/Order/checkout-attempt'
import type { OrderTimes } from '../../app/Actions/Order/order-times'
import type { startAndroidDevice } from './android-device'
import { strict as assert } from 'node:assert'
import { createI18n, type Translations } from '@stacksjs/i18n/client'
import de from '../../locales/de.yml'
import en from '../../locales/en.yml'
import nl from '../../locales/nl.yml'
import { orderDayLabel, orderSlotLabel } from '../../app/Shared/order-time'

/** Both orders in the isolated buyer journey settle without a card. */
export function recoveredBuyerOrder(attempt: CheckoutAttemptView) {
  return attempt.state === 'succeeded' ? attempt.receipt : null
}

export const slug = 'zur-schwebenden-laterne'
export const restaurant = 'Zur Schwebenden Laterne'
export const dish = 'Bergische Kartoffelsuppe'
export const street = 'Neumarkt 10'
export const city = 'Wuppertal'
export const confirmation = `${street}, ${city}`

export const acceptanceLocales = ['en', 'de', 'nl'] as const
export type AcceptanceLocale = typeof acceptanceLocales[number]

export function acceptanceCopy(locale: AcceptanceLocale) {
  return createI18n({ locale, messages: { en, de, nl } as Translations })
}

export async function buyerSchedule(origin: string) {
  const response = await fetch(`${origin}/api/businesses/${slug}/order-times`, { signal: AbortSignal.timeout(20_000) })
  assert.equal(response.status, 200)
  const times: OrderTimes = (await response.json()).data
  const cutoff = Date.now() + 24 * 60 * 60_000
  for (const { date, slots } of times.days) {
    const slot = slots.find(time => Date.parse(time) > cutoff)
    if (slot)
      return { date, slot, timeZone: times.timeZone }
  }
  assert.fail('The demo restaurant must have a scheduled slot at least one day away')
}

export async function reviewBuyerCheckout(
  device: Awaited<ReturnType<typeof startAndroidDevice>>,
  fulfilment: 'pickup' | 'delivery',
  { date, slot, timeZone }: Awaited<ReturnType<typeof buyerSchedule>>,
  note?: string,
  locale: AcceptanceLocale = 'en',
) {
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
}
