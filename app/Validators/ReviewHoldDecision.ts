import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const REVIEW_HOLD_DECISIONS = ['publish', 'reject'] as const

export type ReviewHoldDecision = typeof REVIEW_HOLD_DECISIONS[number]

const ALLOWED_REVIEW_HOLD_DECISIONS = new Set<string>(REVIEW_HOLD_DECISIONS)

/**
 * Operator held-review moderation decision validator (`'ReviewHoldDecision'`
 * or `'review-hold-decision'`).
 */
export default defineValidator({
  name: 'ReviewHoldDecision',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_REVIEW_HOLD_DECISIONS.has(value))
      return t('replies.held_review_invalid')

    return true
  },
})
