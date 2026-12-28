import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const REFUND_SETTLERS = ['restaurant', 'platform'] as const

export type RefundSettler = typeof REFUND_SETTLERS[number]

const ALLOWED_REFUND_SETTLERS = new Set<string>(REFUND_SETTLERS)

/**
 * External dine-in refund settlement party validator (`'RefundSettler'` or
 * `'refund-settler'`).
 */
export default defineValidator({
  name: 'RefundSettler',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_REFUND_SETTLERS.has(value))
      return t('dine_refunds.unavailable')

    return true
  },
})
