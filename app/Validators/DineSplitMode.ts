import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

export const DINE_SPLIT_MODES = ['single_payer', 'even', 'by_item'] as const

export type DineSplitMode = typeof DINE_SPLIT_MODES[number]

const ALLOWED_DINE_SPLIT_MODES = new Set<string>(DINE_SPLIT_MODES)

/**
 * Table bill split mode validator (`'DineSplitMode'` or `'dine-split-mode'`).
 */
export default defineValidator({
  name: 'DineSplitMode',
  rule: schema => schema.string().required(),

  validate(value) {
    if (!ALLOWED_DINE_SPLIT_MODES.has(value))
      return t('table.error_invalid_split')

    return true
  },
})
