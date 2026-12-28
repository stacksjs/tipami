import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const ORDER_ISSUE_CATEGORIES = [
  'missing_item',
  'wrong_item',
  'damaged_in_transit',
  'cold_or_late',
  'never_delivered',
] as const

export type OrderIssueCategoryValue = typeof ORDER_ISSUE_CATEGORIES[number]

const ALLOWED_ORDER_ISSUE_CATEGORIES = new Set<string>(ORDER_ISSUE_CATEGORIES)

/**
 * Buyer order-issue report category validator (`'OrderIssueCategory'` or
 * `'order-issue-category'`).
 */
export default defineValidator({
  name: 'OrderIssueCategory',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_ORDER_ISSUE_CATEGORIES.has(value))
      return t('refusals.issue_category')

    return true
  },
})
