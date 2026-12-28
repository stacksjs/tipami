import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const DINE_SHARE_CLOSE_MODES = ['paid_directly', 'written_off'] as const

export type DineShareCloseMode = typeof DINE_SHARE_CLOSE_MODES[number]

const ALLOWED_DINE_SHARE_CLOSE_MODES = new Set<string>(DINE_SHARE_CLOSE_MODES)

/**
 * Off-platform dine-in share close reason validator (`'DineShareCloseMode'` or
 * `'dine-share-close-mode'`).
 */
export default defineValidator({
  name: 'DineShareCloseMode',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_DINE_SHARE_CLOSE_MODES.has(value))
      return t('merchant_tabs.share_unavailable')

    return true
  },
})
