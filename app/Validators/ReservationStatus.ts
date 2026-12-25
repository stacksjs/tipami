import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const RESERVATION_TRANSITION_STATUSES = [
  'seated',
  'completed',
  'cancelled',
  'no_show',
] as const

const ALLOWED_RESERVATION_STATUSES = new Set<string>(RESERVATION_TRANSITION_STATUSES)

/**
 * Restaurant table-reservation transition status validator
 * (`'ReservationStatus'` or `'reservation-status'`).
 */
export default defineValidator({
  name: 'ReservationStatus',
  rule: schema => schema.string().required(),
  transform: value => value.trim().toLowerCase(),

  validate(value) {
    if (!ALLOWED_RESERVATION_STATUSES.has(value))
      return t('reservations.status_invalid')

    return true
  },
})
