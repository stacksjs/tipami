import type { ActivitySender } from './activity-push'
import { craftActivityState, isUnregisteredApplePush, sendLiveActivity } from '@stacksjs/push'

/** How one Live Activity update reaches Apple: `sendLiveActivity` from `@stacksjs/push`. */
export type LiveActivityDelivery = typeof sendLiveActivity

/**
 * An order's Live Activity update, handed to whatever delivers it to Apple.
 *
 * `activity-push.ts` decides what a phone is told. This is the one place that
 * says it: the state becomes the content state Craft's widget decodes, and
 * the times become Apple's. Apple's answer for the token comes back as
 * whether the activity is gone for good and whether this update went out.
 */
export function activitySenderFor(deliver: LiveActivityDelivery): ActivitySender {
  return async (token, update) => {
    const result = await deliver(token, {
      event: update.event,
      contentState: craftActivityState(update.state),
      timestamp: new Date(update.at),
      ...(update.staleAt ? { staleDate: new Date(update.staleAt) } : {}),
      ...(update.dismissAt ? { dismissalDate: new Date(update.dismissAt) } : {}),
      priority: update.urgent ? 'high' : 'normal',
    })

    const answer = (result.data as { results?: Array<{ success: boolean, status: number, reason?: string }> } | undefined)?.results?.[0]
    return { gone: Boolean(answer && isUnregisteredApplePush(answer)), delivered: Boolean(answer?.success) }
  }
}

/**
 * The sender the app uses. The signing key, team and bundle ID are the app's
 * push credentials (`config/services.ts`, `apns`). Without them nothing is
 * sent and the phone is still owed the state, which is what a development
 * machine wants.
 */
export const sendToApple: ActivitySender = activitySenderFor(sendLiveActivity)
