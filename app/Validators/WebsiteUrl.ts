import { defineValidator } from '@stacksjs/validation'

/**
 * Public HTTP(S) website URL validator (`'WebsiteUrl'` or `'website-url'`).
 *
 * Trims input, prepends `https://` when no scheme is provided, and rejects
 * non-HTTP(S) schemes or hostnames without a dot.
 */
export default defineValidator({
  name: 'WebsiteUrl',
  rule: schema => schema.string().required(),
  transform(value) {
    const trimmed = value.trim().slice(0, 200)
    if (!trimmed)
      return ''
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  },

  validate(value) {
    if (!value)
      return 'Must be a valid website URL.'

    try {
      const url = new URL(value)
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname || !url.hostname.includes('.'))
        return 'Must be a valid website URL.'
      return true
    }
    catch {
      return 'Must be a valid website URL.'
    }
  },
})
