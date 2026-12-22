import type { OrderActivityFarewell, OrderActivityOptions } from '../../app/Shared/order-activity-state'
import type { NativeLiveActivities } from '@stacksjs/stx/native/live-activity'
import { craftRoot, hasNativeMobileHost, whenBridgeReady } from '@stacksjs/mobile/browser'
import { send } from '../functions/session'
import type { OrderActivitiesSignOut } from './order-activity-sign-out'
import type { OrderActivities } from './order-activity-phone'
import { createOrderActivities } from './order-activity-phone'

// The state itself is built in a module with no phone in it, which the server
// shares. Exported from here too, where the pages have always found it.
export { APP_SCHEME, orderActivity, orderActivityEnd, orderActivityId, trackingLink } from '../../app/Shared/order-activity-state'
export type { OrderActivityFarewell, OrderActivityOptions } from '../../app/Shared/order-activity-state'

/**
 * An order on the lock screen and in the Dynamic Island.
 *
 * In the iPhone app, an order that is on its way is a Live Activity: the name
 * of the place, what is happening, when it arrives, and how far along it is,
 * without opening anything. It is the tracking page said in one line, so it is
 * built from the same `orderProgress` the page reads.
 *
 * The app keeps it in step while it is open. For the rest of the time it
 * asks Apple for a push token for the activity and leaves it with the server,
 * which then tells the lock screen itself when the order changes
 * (`app/Actions/Order/activity-push.ts`). An activity nobody could reach is
 * marked stale at the end of its arrival window, and says to open Tipami,
 * instead of showing an estimate that stopped being true.
 *
 * An order that ends says so before it goes: a delivery stays on the lock
 * screen for half an hour as "Order delivered at 12:27 PM" with a row of
 * stars, and a tap on it opens the rating page (`finishOrderActivity`).
 */

let phone: OrderActivities | null | undefined

/** The phone's Live Activity service, once per page, or null where there is none. */
async function phoneActivities(): Promise<OrderActivities | null> {
  if (phone !== undefined)
    return phone
  if (!hasNativeMobileHost() || !await whenBridgeReady())
    return phone = null

  const root = craftRoot()
  const bridge: NativeLiveActivities | null = root?.platform === 'ios'
    ? (root.liveActivity as NativeLiveActivities | null | undefined) ?? null
    : null
  if (!bridge || !await bridge.isAvailable().catch(() => false))
    return phone = null

  return phone = createOrderActivities(bridge, async (code, token) => (await send(`/api/orders/track/${encodeURIComponent(code)}/activity`, {
    pushToken: token,
    locale: globalThis.document?.documentElement?.lang || 'en',
  })).ok)
}

/**
 * Bring the phone's activity in step with an order, or end it.
 *
 * Safe to call from any page on every refresh, and a no-op in a browser.
 */
export async function syncOrderActivity(options: OrderActivityOptions | null): Promise<void> {
  await (await phoneActivities())?.sync(options)
}

/** End an order's activity, on its last word where it has one. */
export async function finishOrderActivity(code: string, farewell: OrderActivityFarewell | null): Promise<void> {
  await (await phoneActivities())?.finish(code, farewell)
}

/** Finish the activities of orders this page is not following. */
export async function settleOrderActivities(following: string | null, read: (code: string) => Promise<OrderActivityFarewell | null | undefined>): Promise<void> {
  await (await phoneActivities())?.settle(following, read)
}

/**
 * This phone's order activities as its buyer signs out: their push tokens
 * for `/logout` to forget, and a way to end them. Nothing in a browser.
 */
export async function orderActivitiesOnSignOut(): Promise<OrderActivitiesSignOut> {
  return await (await phoneActivities())?.signOut() ?? { tokens: [], end: async () => {} }
}
