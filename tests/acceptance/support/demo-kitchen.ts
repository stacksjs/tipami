import type { CheckoutAttemptView } from '../../../app/Actions/Order/checkout-attempt'
import type { Menu } from '../../../app/Actions/Order/menu'
import type { OrderTimes } from '../../../app/Actions/Order/order-times'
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

export async function buyerAddition(origin: string) {
  const response = await fetch(`${origin}/api/businesses/${slug}/menu`, { signal: AbortSignal.timeout(20_000) })
  assert.equal(response.status, 200)
  const menu: Menu = (await response.json()).data
  const pancakes = menu.sections.flatMap(section => section.items).find(item => item.name === 'Reibekuchen')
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
