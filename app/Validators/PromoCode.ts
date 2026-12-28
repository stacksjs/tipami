import { normalizePromoCode } from '@stacksjs/commerce/promo'
import { defineValidator } from '@stacksjs/validation'
import { t } from '../Actions/Locale/translate'

/**
 * Restaurant promo code validator (`'PromoCode'` or `'promo-code'`).
 * Normalizes the code via `@stacksjs/commerce/promo` and requires at least 3 characters.
 */
export default defineValidator({
  name: 'PromoCode',
  rule: schema => schema.string().required(),
  transform: value => normalizePromoCode(value),

  validate(value) {
    if (value.length < 3)
      return t('promos.code_too_short')

    return true
  },
})
