import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const MEDIA_KINDS = ['businesses', 'reviews'] as const

export type MediaKind = typeof MEDIA_KINDS[number]

const ALLOWED_MEDIA_KINDS = new Set<string>(MEDIA_KINDS)

/**
 * Uploaded photo collection kind validator (`'MediaKind'` or `'media-kind'`).
 */
export default defineValidator({
  name: 'MediaKind',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_MEDIA_KINDS.has(value))
      return t('replies.not_found')

    return true
  },
})
