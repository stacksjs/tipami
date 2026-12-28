import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const CSA_MEMBERSHIP_ACTIONS = ['pause', 'resume', 'cancel'] as const

export type CsaMembershipAction = typeof CSA_MEMBERSHIP_ACTIONS[number]

const ALLOWED_CSA_ACTIONS = new Set<string>(CSA_MEMBERSHIP_ACTIONS)

/**
 * CSA membership lifecycle action validator (`'CsaAction'` or `'csa-action'`).
 */
export default defineValidator({
  name: 'CsaAction',
  rule: schema => schema.string().required(),
  transform: value => value.trim().toLowerCase(),

  validate(value) {
    if (!ALLOWED_CSA_ACTIONS.has(value))
      return t('shares.request_failed')

    return true
  },
})
