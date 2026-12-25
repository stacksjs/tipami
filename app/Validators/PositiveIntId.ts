import { defineValidator } from '@stacksjs/validation'

/**
 * Safe positive integer identifier (`'PositiveIntId'` or `'positive-id'`).
 *
 * Rejects floats, zero, negative numbers, and integers beyond
 * `Number.MAX_SAFE_INTEGER`. Pair with `{ rule: schema.number().integer().positive(), validator: 'positive-id' }`
 * on optional PATCH fields.
 */
export default defineValidator({
  name: 'PositiveIntId',
  rule: schema => schema.number().integer().positive().required(),

  validate(value) {
    if (!Number.isSafeInteger(value) || value <= 0)
      return 'Must be a positive integer.'

    return true
  },
})
