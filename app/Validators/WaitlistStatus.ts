import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const WAITLIST_TRANSITION_STATUSES = [
  'notified',
  'seated',
  'cancelled',
  'no_show',
] as const

const ALLOWED_WAITLIST_STATUSES = new Set<string>(WAITLIST_TRANSITION_STATUSES)

/**
 * Host-stand waitlist transition status validator (`'WaitlistStatus'` or
 * `'waitlist-status'`).
 */
export default defineValidator({
  name: 'WaitlistStatus',
  rule: schema => schema.string().required(),
  transform: value => value.trim().toLowerCase(),

  validate(value) {
    if (!ALLOWED_WAITLIST_STATUSES.has(value))
      return t('refusals.waitlist_status')

    return true
  },
})
