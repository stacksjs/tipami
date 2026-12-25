import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Reusable email validator (`'NormalizedEmail'` or `'email'`).
 *
 * Trims and lowercases the supplied address via `transform`, then verifies
 * practical RFC-style syntax and length bounds (<= 254 chars, no control
 * characters). Works as a required string validator by default, or optional on
 * PATCH payloads when paired with `{ rule: schema.string(), validator: 'email' }`.
 */
export default defineValidator({
  name: 'NormalizedEmail',
  rule: schema => schema.string().required(),
  transform: value => value.trim().toLowerCase(),

  validate(value) {
    if (!value || value.length > 254 || /[\r\n\0]/.test(value) || !EMAIL_PATTERN.test(value))
      return t('refusals.email_invalid')

    return true
  },
})
