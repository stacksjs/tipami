import { currentLocale, translateFor } from '../Locale/translate'

export interface DiningMetadataInput {
  priceTier?: number | null
  currency?: string
  priceRangeLabel?: string | null
  paymentOptions?: string[] | null
  cuisine?: string | null
  dressCode?: string | null
  diningStyle?: string | null
  parking?: string | null
  phone?: string | null
}

export interface DiningMetadata {
  priceRange: string
  paymentOptions: string[]
  cuisine: string
  dressCode: string
  diningStyle: string
  parking: string
  phone: string
}

function priceRangeForTier(tier: number, currency: string, locale: string): string {
  const money = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currency.toLowerCase() === 'eur' ? 'EUR' : 'USD',
    maximumFractionDigits: 0,
  })
  if (tier === 1)
    return translateFor('dine_out.price_under', locale, { price: money.format(15) })
  if (tier === 4)
    return translateFor('dine_out.price_over', locale, { price: money.format(51) })
  return translateFor('dine_out.price_between', locale, {
    low: money.format(tier === 2 ? 16 : 31),
    high: money.format(tier === 2 ? 30 : 50),
  })
}

export function resolveDiningMetadata(input: DiningMetadataInput, locale = currentLocale()): DiningMetadata {
  const currency = String(input.currency ?? 'usd')
  const tier = Math.max(1, Math.min(4, Math.round(Number(input.priceTier) || 2)))
  const defaultStyle = tier >= 4 ? translateFor('dine_out.fine', locale) : tier === 3 ? translateFor('dine_out.upscale', locale) : translateFor('dine_out.casual_dining', locale)
  const defaultDress = tier >= 4 ? translateFor('dine_out.elegant', locale) : tier === 3 ? translateFor('dine_out.business_casual', locale) : translateFor('dine_out.casual', locale)
  const defaultPayments = ['AMEX', 'Visa', 'Mastercard', 'Apple Pay']

  return {
    priceRange: String(input.priceRangeLabel ?? '').trim() || priceRangeForTier(tier, currency, locale),
    paymentOptions: Array.isArray(input.paymentOptions) && input.paymentOptions.length > 0
      ? input.paymentOptions.map(p => String(p).trim()).filter(Boolean)
      : defaultPayments,
    cuisine: String(input.cuisine ?? '').trim() || translateFor('dine_out.local_kitchen', locale),
    dressCode: String(input.dressCode ?? '').trim() || defaultDress,
    diningStyle: String(input.diningStyle ?? '').trim() || defaultStyle,
    parking: String(input.parking ?? '').trim() || translateFor('dine_out.public_lot', locale),
    phone: String(input.phone ?? '').trim(),
  }
}
