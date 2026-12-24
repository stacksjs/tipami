import type { OrderActivityFarewell, OrderActivityOptions } from '../../app/Shared/order-activity-state'
import type { NativeLiveActivities, NativeLiveActivityFinalState } from '@stacksjs/stx/native/live-activity'
import type { OrderActivitiesSignOut } from './order-activity-sign-out'
import { createLiveActivity } from '@stacksjs/stx/native/live-activity'
import { orderActivitiesForSignOut } from './order-activity-sign-out'
import { orderActivityId } from '../../app/Shared/order-activity-state'

/*
 * The phone's side of an order's Live Activity, for whoever holds the bridge:
 * a web page in the app's shell (`order-activity.ts`) and the native screens
 * (`native-order-activity.ts`).
 */

export interface OrderActivities {
  /** Bring the phone's activity in step with an order, or end it. */
  sync: (options: OrderActivityOptions | null) => Promise<void>
  finish: (code: string, farewell: OrderActivityFarewell | null) => Promise<void>
  settle: (following: string | null, read: (code: string) => Promise<OrderActivityFarewell | null | undefined>) => Promise<void>
  signOut: () => Promise<OrderActivitiesSignOut>
}

/** Leaves an activity's push token with the server; true once it has it. */
export type KeepActivityToken = (code: string, token: string) => Promise<boolean>

/**
 * The final state as the phone takes it, or undefined to leave at once.
 *
 * Every field the live state may have set is named, null where the ending
 * has none: the phone merges a state over the last one, and "Call" must not
 * outlive the delivery.
 */
function lastWord(farewell: OrderActivityFarewell | null, watched: boolean, now = Date.now()): NativeLiveActivityFinalState | undefined {
  // Counted from `now`, the time left is only true for a page that saw it end.
  if (!farewell || (!farewell.timed && !watched))
    return undefined

  const seconds = Math.round((farewell.dismissAt - now) / 1000)
  if (seconds <= 0)
    return undefined

  return {
    ...farewell.state,
    actions: null,
    detailAccent: null,
    detailAccentTone: null,
    staleAt: null,
    dismissAfterSeconds: seconds,
  }
}

export function createOrderActivities(bridge: NativeLiveActivities, keepToken: KeepActivityToken): OrderActivities {
  // A failure here must never reach the page: the order is fine either way.
  const controller = createLiveActivity(bridge, () => {})
  /** The activity this controller holds, by the id it was started under. */
  let held: string | null = null
  /** The token each activity last left with the server, so an unchanged one is not sent again. */
  const registered = new Map<string, string>()
  /** The hand-over under way for each activity. Two readings of an order in quick succession must not both send its token. */
  const leaving = new Map<string, Promise<void>>()

  async function sync(options: OrderActivityOptions | null): Promise<void> {
    if (!options) {
      held = null
      await controller.end()
      return
    }

    held = options.activityId
    await controller.update({ ...options, remoteUpdates: true })
    const { activityId } = options
    // One after the other, so the second finds what the first left, or a token Apple has replaced since.
    const turn = (leaving.get(activityId) ?? Promise.resolve()).then(() => registerToken(activityId))
    leaving.set(activityId, turn)
    void turn.then(() => leaving.get(activityId) === turn && leaving.delete(activityId))
  }

  /**
   * End an order's activity, on its last word where it has one.
   *
   * The page that watched the order end finishes the activity it holds. A page
   * opened afterwards holds none, and finds the one an earlier visit left by
   * the order's id. Either way a delivery's last word only stays for what is
   * left of its half hour, so an order opened the next morning just clears.
   */
  async function finish(code: string, farewell: OrderActivityFarewell | null): Promise<void> {
    const activityId = orderActivityId(code)
    if (held === activityId) {
      held = null
      await controller.end(lastWord(farewell, true))
      return
    }

    const left = (await bridge.list().catch(() => [])).filter(activity => activity.activityId === activityId)
    const final = lastWord(farewell, false)
    await Promise.all(left.map(activity => (final ? bridge.end(activity.id, final) : bridge.end(activity.id)).catch(() => {})))
  }

  /**
   * Finish the activities of orders this page is not following.
   *
   * The home page follows the newest live order. One that ended while the app
   * was closed, with nobody to tell the lock screen, would sit there claiming
   * to be on its way. `read` answers for an order's code: its farewell, null to
   * clear it at once, or undefined to leave it alone (still live, or unknown
   * for now). Nothing is asked when the phone shows none.
   */
  async function settle(following: string | null, read: (code: string) => Promise<OrderActivityFarewell | null | undefined>): Promise<void> {
    const prefix = orderActivityId('')
    const others = (await bridge.list().catch(() => []))
      .map(activity => activity.activityId)
      .filter(id => id.startsWith(prefix) && id !== orderActivityId(following ?? ''))

    for (const code of new Set(others.map(id => id.slice(prefix.length)))) {
      const farewell = await read(code).catch(() => undefined)
      if (farewell !== undefined)
        await finish(code, farewell)
    }
  }

  async function signOut(): Promise<OrderActivitiesSignOut> {
    const ending = await orderActivitiesForSignOut(bridge)
    return {
      tokens: ending.tokens,
      end: async () => {
        held = null
        registered.clear()
        await ending.end()
      },
    }
  }

  /**
   * Leave the activity's push token with the server.
   *
   * Read again on every sync, since Apple may replace a token while the
   * activity lives, and posted only when it differs from the last one posted.
   * The tracking code in the activity's id says which order. Nothing here may
   * disturb the page: no token, no network or an older shell all mean the
   * activity simply stays one the app updates while it is open.
   */
  async function registerToken(activityId: string): Promise<void> {
    try {
      if (typeof bridge.pushToken !== 'function')
        return
      const activity = (await bridge.list()).find(entry => entry.activityId === activityId)
      const token = activity ? await bridge.pushToken(activity.id) : null
      if (typeof token !== 'string' || !token || registered.get(activityId) === token)
        return
      if (await keepToken(activityId.slice(orderActivityId('').length), token))
        registered.set(activityId, token)
    }
    catch {
      // The order is fine either way.
    }
  }

  return { sync, finish, settle, signOut }
}
