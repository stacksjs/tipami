import type { CheckoutAttemptView } from '../../../app/Actions/Order/checkout-attempt'
import type { Menu } from '../../../app/Actions/Order/menu'
import type { OrderTimes } from '../../../app/Actions/Order/order-times'
import type { SimulatorStep } from '@stacksjs/mobile/testing'
import { strict as assert } from 'node:assert'

/**
 * The seeded kitchen the buyer flows order from, on every platform: its
 * listing, the dish they order, and the address a delivery goes to.
 */
export const slug = 'zur-schwebenden-laterne'
export const restaurant = 'Zur Schwebenden Laterne'
export const dish = 'Bergische Kartoffelsuppe'
export const street = 'Neumarkt 10'
export const city = 'Wuppertal'
export const confirmation = `${street}, ${city}`

/** Both orders in the isolated buyer journey settle without a card. */
export function recoveredBuyerOrder(attempt: CheckoutAttemptView) {
  return attempt.state === 'succeeded' ? attempt.receipt : null
}

async function menuItem(origin: string, name: string) {
  const response = await fetch(`${origin}/api/businesses/${slug}/menu`, { signal: AbortSignal.timeout(20_000) })
  assert.equal(response.status, 200)
  const menu: Menu = (await response.json()).data
  return menu.sections.flatMap(section => section.items).find(item => item.name === name)
}

/**
 * The iPhone steps that open the demo dish from the menu, by its button's own
 * id. Scrolling to the word "Add" stops at the first text that contains it,
 * and "Add to list" stands above the menu.
 */
export async function iosDishSteps(origin: string): Promise<(label: string) => SimulatorStep[]> {
  const item = await menuItem(origin, dish)
  assert(item, `The demo menu needs ${dish}`)
  const id = `native-menu-item-action-${item.id}`
  return label => [
    { command: 'scrollto', text: id },
    { command: 'labelid', id, text: label },
    { command: 'tapid', text: id },
  ]
}

export async function buyerAddition(origin: string) {
  const pancakes = await menuItem(origin, 'Reibekuchen')
  const salmon = pancakes?.groups.flatMap(group => group.options).find(option => option.name === 'Lachs')
  assert(pancakes && salmon && salmon.priceDeltaCents > 0, 'The demo menu needs potato pancakes with a paid salmon option')
  return { pancakes, salmon, unitCents: pancakes.priceCents + salmon.priceDeltaCents }
}

/** The first slot the demo kitchen offers at least a day ahead, so a run never races closing time. */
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
