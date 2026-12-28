import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const LISTING_ACTIONS = ['hide', 'restore'] as const

export type ListingAction = typeof LISTING_ACTIONS[number]

const ALLOWED_LISTING_ACTIONS = new Set<string>(LISTING_ACTIONS)

/**
 * Operator listing visibility action validator (`'ListingAction'` or
 * `'listing-action'`).
 */
export default defineValidator({
  name: 'ListingAction',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_LISTING_ACTIONS.has(value))
      return t('replies.listing_action_invalid')

    return true
  },
})
