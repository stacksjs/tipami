import { formatCurrency, minorToMajor } from '@stacksjs/commerce/money'

/**
 * Money as a person reads it, in one place for the server and the page.
 *
 * Amounts are integer minor units in the market's currency; the locale decides the
 * symbol's side, the separators and the spacing ("$38.00", "38,00 €",
 * "€ 38,00"). A label glued together from a symbol and `toFixed(2)` prints
 * the American form on every page, which is what this replaces.
 */

/** The number format each site language reads, kept in step with `money()` in the browser. */
const NUMBER_LOCALES: Record<string, string> = { en: 'en-US', de: 'de-DE', nl: 'nl-NL' }

export function numberLocale(locale: string): string {
  const base = String(locale || 'en').toLowerCase().split(/[-_]/)[0] ?? 'en'
  return NUMBER_LOCALES[base] ?? (locale || 'en-US')
}

export interface FormatMoneyOptions {
  /** Drop ".00" from a whole amount: "€25" on a badge rather than "€25.00". */
  trimZeroCents?: boolean
}

export function formatMoney(cents: number, currency: string, locale: string, options: FormatMoneyOptions = {}): string {
  const amount = minorToMajor(cents, currency)
  const code = String(currency || 'usd').trim().toUpperCase()
  const whole = options.trimZeroCents === true && Number.isInteger(amount)
  if (!whole && /^[A-Z]{3}$/.test(code))
    return formatCurrency(cents, code, numberLocale(locale))
  try {
    return new Intl.NumberFormat(numberLocale(locale), {
      style: 'currency',
      currency: code,
      ...(whole ? { minimumFractionDigits: 0, maximumFractionDigits: 0 } : {}),
    }).format(amount)
  }
  catch {
    // An unknown currency code: the amount, and the code a person can still read.
    return `${code} ${whole ? amount.toFixed(0) : amount.toFixed(2)}`
  }
}
