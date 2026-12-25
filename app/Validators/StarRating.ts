import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

/**
 * Five-star review rating validator (`'StarRating'` or `'star-rating'`).
 *
 * Rounds numeric ratings and enforces the inclusive 1..5 star range.
 */
export default defineValidator({
  name: 'StarRating',
  rule: schema => schema.number().required(),
  transform: value => Math.round(value),

  validate(value) {
    if (!Number.isFinite(value) || value < 1 || value > 5)
      return t('refusals.review_stars')

    return true
  },
})
