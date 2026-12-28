import { defineValidator } from '@stacksjs/validation'

export const ORDER_ISSUE_DECISIONS = [
  'approve_refund',
  'approve_credit',
  'reject',
] as const

export type OrderIssueDecision = typeof ORDER_ISSUE_DECISIONS[number]

const ALLOWED_ORDER_ISSUE_DECISIONS = new Set<string>(ORDER_ISSUE_DECISIONS)

/**
 * Operator order-issue adjudication decision validator (`'OrderIssueDecision'`
 * or `'order-issue-decision'`).
 */
export default defineValidator({
  name: 'OrderIssueDecision',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_ORDER_ISSUE_DECISIONS.has(value))
      return 'Choose a valid decision for the report.'

    return true
  },
})
