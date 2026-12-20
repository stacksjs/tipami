import type { NativeLiveActivities } from '@stacksjs/stx/native/live-activity'
import { orderActivityId } from '../../app/Shared/order-activity-state'

export interface OrderActivitiesSignOut {
  /** Push tokens for `/logout` to forget (`activity_tokens`). */
  tokens: string[]
  /** End the activities, once the sign-out went through. */
  end: () => Promise<void>
}

/**
 * This phone's order Live Activities, as its buyer signs out.
 *
 * Without this the lock screen went on following the previous person's
 * orders, and the server went on pushing to it. The tokens go with `/logout`,
 * which forgets them server-side (app/Actions/Account/sign-out-device.ts),
 * and the activities end at once with no last word: the next person has
 * nothing to read there. Never throws; signing out goes on whatever the
 * phone answers.
 */
export async function orderActivitiesForSignOut(bridge: NativeLiveActivities | null | undefined): Promise<OrderActivitiesSignOut> {
  if (!bridge)
    return { tokens: [], end: async () => {} }
  const prefix = orderActivityId('')
  const activities = (await bridge.list().catch(() => [])).filter(activity => activity.activityId.startsWith(prefix))
  const tokens: string[] = []
  for (const activity of activities) {
    const token = typeof bridge.pushToken === 'function' ? await bridge.pushToken(activity.id).catch(() => null) : null
    if (typeof token === 'string' && token)
      tokens.push(token)
  }
  return {
    tokens,
    end: async () => {
      await Promise.all(activities.map(activity => bridge.end(activity.id).catch(() => {})))
    },
  }
}

/** The `/logout` body that names what this phone leaves behind. */
export function signOutBody(parts: { offerDevice?: string, activityTokens?: string[] }): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  if (parts.offerDevice)
    body.offer_device = parts.offerDevice
  if (parts.activityTokens?.length)
    body.activity_tokens = parts.activityTokens
  return body
}
