import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

/**
 * Dining party size validator (`'PartySize'` or `'party-size'`).
 *
 * Rounds numeric input to the nearest whole guest and enforces an inclusive
 * range of 1..20 diners.
 */
export default defineValidator({
  name: 'PartySize',
  rule: schema => schema.number().required(),
  transform: value => Math.round(value),

  validate(value) {
    if (!Number.isFinite(value) || value < 1 || value > 20)
      return t('refusals.waitlist_size')

    return true
  },
})
