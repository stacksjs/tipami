import { defineValidator } from '@stacksjs/validation'

/**
 * Parameterized trimmed text validator (`'TrimmedText:min,max'` or
 * `'trimmed-text:min,max'`).
 *
 * Trims surrounding whitespace via `transform` before checking inclusive
 * character length bounds (`min` defaults to `1`, `max` defaults to unbounded).
 * For optional PATCH fields, wrap as `{ rule: schema.string(), validator: 'trimmed-text:0,280' }`
 * so omitted fields skip validation while supplied values are trimmed and checked.
 */
export default defineValidator({
  name: 'TrimmedText',
  parameterized: true,
  rule: schema => schema.string().required(),
  transform: value => value.trim(),

  validate(value, { field, args }) {
    const min = args[0] !== undefined && args[0] !== '' ? Number(args[0]) : 1
    const max = args[1] !== undefined && args[1] !== '' ? Number(args[1]) : Number.POSITIVE_INFINITY

    if (!Number.isFinite(min) || min < 0)
      throw new RangeError(`[validation] TrimmedText min bound must be a non-negative number (received "${args[0]}").`)
    if (Number.isNaN(max) || max < min)
      throw new RangeError(`[validation] TrimmedText max bound must be >= min (received "${args[1]}").`)

    const length = Array.from(value).length
    if (length < min)
      return `${field} must be at least ${min} characters.`
    if (length > max)
      return `${field} must be at most ${max} characters.`

    return true
  },
})
