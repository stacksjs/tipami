import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const GROUP_ORDER_STATUSES = ['open', 'locked', 'cancelled'] as const

export type GroupOrderStatus = typeof GROUP_ORDER_STATUSES[number]

const ALLOWED_GROUP_ORDER_STATUSES = new Set<string>(GROUP_ORDER_STATUSES)

/**
 * Group order status transition validator (`'GroupOrderStatus'` or
 * `'group-order-status'`).
 */
export default defineValidator({
  name: 'GroupOrderStatus',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_GROUP_ORDER_STATUSES.has(value))
      return t('group_order.missing')

    return true
  },
})
