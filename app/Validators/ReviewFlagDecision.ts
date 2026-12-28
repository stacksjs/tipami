import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const REVIEW_FLAG_DECISIONS = ['hide_review', 'dismiss'] as const

export type ReviewFlagDecision = typeof REVIEW_FLAG_DECISIONS[number]

const ALLOWED_REVIEW_FLAG_DECISIONS = new Set<string>(REVIEW_FLAG_DECISIONS)

/**
 * Operator review-flag moderation decision validator (`'ReviewFlagDecision'`
 * or `'review-flag-decision'`).
 */
export default defineValidator({
  name: 'ReviewFlagDecision',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_REVIEW_FLAG_DECISIONS.has(value))
      return t('replies.review_report_invalid')

    return true
  },
})
