import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const SURPLUS_PICKUP_OPERATIONS = ['verify', 'collect'] as const

export type SurplusPickupOperation = typeof SURPLUS_PICKUP_OPERATIONS[number]

const ALLOWED_SURPLUS_PICKUP_OPERATIONS = new Set<string>(SURPLUS_PICKUP_OPERATIONS)

/**
 * Rescue bag counter pickup operation validator (`'SurplusPickupOperation'` or
 * `'surplus-pickup-operation'`).
 */
export default defineValidator({
  name: 'SurplusPickupOperation',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_SURPLUS_PICKUP_OPERATIONS.has(value))
      return t('tipami_features.rescue_pickup_not_found')

    return true
  },
})
