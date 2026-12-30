import { DEFAULT_DELIVERY_FEE_SCHEDULE } from '@stacksjs/commerce/marketplace-pricing'
import { say } from '../functions/i18n'
import { formatMoney } from '../../app/Shared/money'

/**
 * The choices the Discover filters offer, and how their values read.
 *
 * Shared by the page (its active-filter chips name the same choices) and the
 * filter components it renders (DiscoverQuickFilters, DiscoverFilterPanel),
 * so a chip and the control that set it always say the same thing.
 */

export interface FilterOption<T> {
  value: T
  label: string
}

/** Where a fee is shown: the currency it is charged in, read the way this page's language writes money. */
export interface FeeFormat {
  currencyCode: string
  locale: string
}

/** A fee ceiling as a person reads it here: "Up to €4" on a German page is "Bis 4 €". */
export function feeCap(cents: number, format: FeeFormat): string {
  return formatMoney(cents, format.currencyCode, format.locale, { trimZeroCents: true })
}

/** The label on a delivery fee ceiling. */
export function underFee(cents: number, format: FeeFormat): string {
  return say('discovery_status.up_to', 'Up to {fee}').replace('{fee}', feeCap(cents, format))
}

export function quickRatingOptions(): FilterOption<number>[] {
  return [
    { value: 0, label: say('filters_ux.any_rating', 'Any rating') },
    { value: 4.5, label: '4.5+ ★' },
    { value: 4, label: '4.0+ ★' },
    { value: 3.5, label: '3.5+ ★' },
  ]
}

export function deliveryFeeOptions(format: FeeFormat): FilterOption<number>[] {
  const { baseCents, maxCents } = DEFAULT_DELIVERY_FEE_SCHEDULE
  const firstCap = Math.ceil((baseCents + 100) / 100) * 100
  const caps = [firstCap, firstCap + 200, firstCap + 400].filter(value => value <= maxCents)
  return [
    { value: 0, label: say('filters_ux.any_fee', 'Any fee') },
    ...caps.map(value => ({ value, label: underFee(value, format) })),
  ]
}

export function dietaryOptions(): FilterOption<string>[] {
  return [
    { value: 'vegan', label: say('storefront_refresh.vegan', 'Vegan') },
    { value: 'vegetarian', label: say('filters_ux.vegetarian', 'Vegetarian') },
    { value: 'gluten-free', label: say('filters_ux.gluten_free', 'Gluten-free') },
    { value: 'halal', label: say('filters_ux.halal', 'Halal') },
    { value: 'dairy-free', label: say('filters_ux.dairy_free', 'Dairy-free') },
  ]
}

/** The minimum ratings the filter panel offers. */
export const RATING_FILTERS: FilterOption<number>[] = [
  { value: 3, label: '3+' },
  { value: 4, label: '4+' },
  { value: 4.5, label: '4.5+' },
]

/**
 * A price tier in this currency: "$$" where the symbol is one character, and
 * "CHF ··" where it is not, since "CHFCHF" reads as nothing.
 */
export function priceTierLabel(tier: number, currency: string): string {
  return currency.trim().length <= 1 ? currency.repeat(tier) : `${currency.trim()} ${'·'.repeat(tier)}`
}

/** The "Show 42 places" line under a set of filters. */
export function showResultsLabel(total: number): string {
  return say('filters_ux.show_results', 'Show {count} places').replace('{count}', String(total))
}
