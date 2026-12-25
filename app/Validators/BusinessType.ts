import { defineValidator } from '@stacksjs/validation'

export const BUSINESS_TYPES = [
  'restaurant',
  'cafe',
  'bakery',
  'bar',
  'home_kitchen',
  'farm',
  'grocery',
] as const

export type BusinessTypeValue = (typeof BUSINESS_TYPES)[number]

const ALLOWED_BUSINESS_TYPES = new Set<string>(BUSINESS_TYPES)

/**
 * Business category validator (`'BusinessType'` or `'business-type'`).
 *
 * Trims and lowercases the input before verifying membership in Tipami's
 * supported business types.
 */
export default defineValidator({
  name: 'BusinessType',
  rule: schema => schema.string().required(),
  transform: value => value.trim().toLowerCase(),

  validate(value) {
    if (!ALLOWED_BUSINESS_TYPES.has(value))
      return `Must be one of: ${BUSINESS_TYPES.join(', ')}.`

    return true
  },
})
