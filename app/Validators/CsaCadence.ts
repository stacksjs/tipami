import { defineValidator } from '@stacksjs/validation'

export const CSA_CADENCES = ['weekly', 'biweekly', 'monthly'] as const

export type CsaCadence = typeof CSA_CADENCES[number]

const ALLOWED_CSA_CADENCES = new Set<string>(CSA_CADENCES)

/**
 * Farm share (CSA) box delivery cadence validator (`'CsaCadence'` or
 * `'csa-cadence'`). Trims and lowercases before checking allowed cadences.
 */
export default defineValidator({
  name: 'CsaCadence',
  rule: schema => schema.string().required(),
  transform: value => value.trim().toLowerCase(),

  validate(value) {
    if (!ALLOWED_CSA_CADENCES.has(value))
      return 'Cadence must be weekly, biweekly, or monthly.'

    return true
  },
})
