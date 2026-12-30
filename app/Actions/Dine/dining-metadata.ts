import type { DiningMetadata, DiningMetadataInput } from '@stacksjs/commerce/reservations'
import { diningPriceBounds, resolveDiningMetadata as diningDetails } from '@stacksjs/commerce/reservations'
import { currentLocale, translateFor } from '../Locale/translate'

export type { DiningMetadata, DiningMetadataInput } from '@stacksjs/commerce/reservations'

function priceRangeForTier(tier: number, currency: string, locale: string): string {
  const money = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currency.toUpperCase(),
    maximumFractionDigits: 0,
  })
  const { low, high } = diningPriceBounds(tier)
  if (low === null)
    return translateFor('dine_out.price_under', locale, { price: money.format(high!) })
  if (high === null)
    return translateFor('dine_out.price_over', locale, { price: money.format(low) })
  return translateFor('dine_out.price_between', locale, {
    low: money.format(low),
    high: money.format(high),
  })
}

export function resolveDiningMetadata(input: DiningMetadataInput, locale = currentLocale()): DiningMetadata {
  const currency = /^[a-z]{3}$/i.test(input.currency ?? '') ? input.currency! : 'usd'
  const tier = Math.max(1, Math.min(4, Math.round(Number(input.priceTier) || 2)))
  const details = diningDetails({
    ...input,
    currency,
    priceRangeLabel: input.priceRangeLabel?.trim() || priceRangeForTier(tier, currency, locale),
    includeAssumedAmenities: false,
  })

  // A price tier cannot tell a guest what to wear or how the room is served.
  return {
    ...details,
    cuisine: input.cuisine?.trim() || translateFor('dine_out.local_kitchen', locale),
    dressCode: input.dressCode?.trim() || '',
    diningStyle: input.diningStyle?.trim() || '',
  }
}
