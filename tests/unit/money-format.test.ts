import { describe, expect, test } from 'bun:test'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { formatMoney, numberLocale } from '../../app/Shared/money'
import { ledgerAmount } from '../../resources/functions/ledger'
import { nativeCurrencySymbol, nativeMoney } from '../../resources/functions/native-api'
import { money } from '../../resources/functions/session'
import { optionPriceLabel } from '../../resources/lib/cart/core'

describe('formatMoney', () => {
  test.each([
    ['en', 'usd', '$38.00'],
    ['de', 'eur', '38,00\u00A0€'],
    ['nl', 'eur', '€\u00A038,00'],
    ['en', 'eur', '€38.00'],
  ])('writes %s %s amounts the way that language reads them', (locale, currency, expected) => {
    expect(formatMoney(3800, currency, locale)).toBe(expected)
  })

  test.each(['en', 'de', 'nl'])('renders menu prices in %s with the basket format and market currency', (locale) => {
    for (const currency of ['usd', 'eur']) {
      const menu = [{ section: 'Sides', items: [{ id: 1, name: 'Bread', price: 625 }] }]
      const place = placeViewModel({ business: {}, currency, menu, hours: [], reviews: [], status: { state: 'unknown' } }, locale)
      expect(place.menu[0]?.items[0]?.price).toBe(formatMoney(625, currency, locale))
    }
  })

  test('drops zero cents only when asked, and only from whole amounts', () => {
    expect(formatMoney(2500, 'eur', 'de', { trimZeroCents: true })).toBe('25\u00A0€')
    expect(formatMoney(250, 'eur', 'de', { trimZeroCents: true })).toBe('2,50\u00A0€')
    expect(formatMoney(2500, 'usd', 'en')).toBe('$25.00')
  })

  test('reads native minor units for zero and three decimal currencies', () => {
    expect(formatMoney(1999, 'jpy', 'en')).toBe('¥1,999')
    for (const currency of ['jpy', 'kwd', 'gbp']) {
      const expected = formatMoney(1999, currency, 'en')
      expect(nativeMoney(1999, nativeCurrencySymbol(currency), 'en')).toBe(expected)
      expect(ledgerAmount(1999, currency, 'en')).toBe(expected)
    }
    expect(formatMoney(1999, 'kwd', 'en')).toContain('1.999')
    expect(formatMoney(1000, 'kwd', 'en', { trimZeroCents: true })).not.toContain('.000')
  })

  test('maps site languages to their number formats', () => {
    expect(numberLocale('de')).toBe('de-DE')
    expect(numberLocale('nl-BE')).toBe('nl-NL')
    expect(numberLocale('en')).toBe('en-US')
  })

  test('an amount taken off keeps its minus, in the page\'s own money helper too', () => {
    expect(formatMoney(-500, 'usd', 'en')).toBe('-$5.00')
    expect(money(-500, 'usd')).toBe('-$5.00')
    expect(money(500, 'usd')).toBe('$5.00')
    expect(money(-0, 'usd')).toBe('$0.00')
    expect(optionPriceLabel({ priceDeltaCents: -150 }, cents => money(cents, 'usd'))).toBe(' -$1.50')
  })

  test('an unknown currency still reads as an amount', () => {
    expect(formatMoney(1234, 'not-a-code', 'en')).toBe('NOT-A-CODE 12.34')
  })
})
