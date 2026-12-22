import type { I18n } from '@stacksjs/i18n/client'
import type { NativeCraft } from '@stacksjs/stx/native'
import type { ActivityOrder } from '../../app/Shared/order-activity-state'
import type { NativeApi } from '../functions/native-api'
import type { OrderActivities } from './order-activity-phone'
import { orderActivity, orderActivityEnd } from '../../app/Shared/order-activity-state'
import { orderProgress } from '../../app/Shared/order-progress'
import { createOrderActivities } from './order-activity-phone'

/**
 * An order on the lock screen, kept in step by the native screens. Does
 * nothing on Android and macOS, and nothing here can fail a screen.
 */
export function nativeOrderActivities(craft: NativeCraft, api: Pick<NativeApi, 'send'>, copy: I18n) {
  const say = (key: string, english: string) => copy.te(key) ? copy.t(key) : english
  let phone: Promise<OrderActivities | null> | undefined

  async function open(): Promise<OrderActivities | null> {
    const bridge = craft.platform === 'ios' ? craft.liveActivity : undefined
    if (!bridge || !await bridge.isAvailable().catch(() => false))
      return null
    return createOrderActivities(bridge, async (code, token) =>
      (await api.send(`/api/orders/track/${encodeURIComponent(code)}/activity`, 'POST', { pushToken: token, locale: copy.locale })).ok)
  }

  async function quietly(work: (activities: OrderActivities) => Promise<void>): Promise<void> {
    try {
      const activities = await (phone ??= open())
      if (activities)
        await work(activities)
    }
    catch {
      // The order is fine either way.
    }
  }

  const farewell = (order: ActivityOrder) => orderActivityEnd(order, orderProgress(order, say, Date.now(), copy.locale), say, Date.now(), copy.locale)

  return {
    /** The lock screen says what this reading of the order says. */
    show: (code: string, order: ActivityOrder) => quietly(async (activities) => {
      const activity = orderActivity(order, orderProgress(order, say, Date.now(), copy.locale), code, say)
      const end = farewell(order)
      if (activity)
        await activities.sync(activity)
      else if (end)
        await activities.finish(code, end)
    }),
    /** Orders that ended while the app was closed say so, or leave. */
    settle: (following: string | null) => quietly(activities => activities.settle(following, async (code) => {
      const response = await api.send(`/api/orders/track/${encodeURIComponent(code)}`)
      if (response.status === 404)
        return null
      const order = response.ok ? response.body?.data as ActivityOrder | undefined : undefined
      return order?.status ? farewell(order) ?? undefined : undefined
    })),
  }
}
