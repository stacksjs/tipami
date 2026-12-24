import { describe, expect, test } from 'bun:test'
import { enterRequestScope, installRequestScope } from '@stacksjs/config'
import { localizedPolicySections } from '../../app/Actions/Account/policy-sections'
import { packingHoldReasons } from '../../app/Actions/Csa/boxes'
import { farmHoldCopy } from '../../app/Actions/Locale/farm-holds'
import { ledgerActivityCopy } from '../../app/Actions/Locale/ledger'
import { ledgerDescriptionKeys } from '../../app/Actions/Money/entry-description'

/*
 * Copy a page builds from keys it computes: a ledger row's kind, a farm hold's
 * reason, a policy's sections. The locale scan only sees literal keys, so a
 * kind or reason added without its translation would reach a German page as
 * `earnings.paid_out`. Each builder is read here in every language.
 */

installRequestScope()

async function inLocale<T>(locale: string, read: () => T): Promise<T> {
  return await Promise.resolve().then(() => {
    enterRequestScope(new Request(`https://tipami.test/${locale}/`)).locale = locale
    return read()
  })
}

function strings(value: unknown): string[] {
  if (typeof value === 'string')
    return [value]
  return Object.values(value as Record<string, unknown>).flatMap(strings)
}

const LOCALES = ['en', 'de', 'nl'] as const

describe.each(LOCALES)('in %s', (locale) => {
  test('every ledger kind and description has words, not a key', async () => {
    const copy = await inLocale(locale, ledgerActivityCopy)

    expect(Object.keys(copy.descriptions).sort()).toEqual([...ledgerDescriptionKeys].sort())
    expect(Object.keys(copy.kinds).sort()).toEqual(['adjustment', 'delivery_fee', 'order_revenue', 'payout', 'refund', 'service_fee', 'tax_collected', 'tax_withheld', 'tip'])
    for (const text of strings(copy))
      expect(text).not.toMatch(/^earnings\.|^$/)
  })

  test('every reason a farm box is held says what it is and what happens next', async () => {
    const copy = await inLocale(locale, farmHoldCopy)

    expect(Object.keys(copy).sort()).toEqual([...packingHoldReasons].sort())
    for (const text of strings(copy))
      expect(text).not.toMatch(/^farm_holds\.|^$/)
  })

  test('the privacy page names a retention period only while one is set', async () => {
    const retention = () => inLocale(locale, () => localizedPolicySections('privacy').map(section => section.body).join(' '))
    const before = process.env.TIPAMI_PERSONAL_DATA_RETENTION_DAYS
    try {
      delete process.env.TIPAMI_PERSONAL_DATA_RETENTION_DAYS
      expect(await retention()).not.toContain('400')
      process.env.TIPAMI_PERSONAL_DATA_RETENTION_DAYS = '400'
      expect(await retention()).toMatch(/\b400 (days|Tagen|dagen)\./)
    }
    finally {
      if (before === undefined)
        delete process.env.TIPAMI_PERSONAL_DATA_RETENTION_DAYS
      else
        process.env.TIPAMI_PERSONAL_DATA_RETENTION_DAYS = before
    }
  })

  test('the terms and privacy pages have a title and body for every section', async () => {
    for (const policy of ['terms', 'privacy'] as const) {
      const sections = await inLocale(locale, () => localizedPolicySections(policy))
      expect(sections.length).toBeGreaterThan(0)
      for (const text of strings(sections))
        expect(text).not.toMatch(/^legal\.|^$/)
    }
  })
})

test('the languages are actually different, not English copied three times', async () => {
  const [en, de, nl] = await Promise.all(LOCALES.map(locale => inLocale(locale, () => ({ ledger: ledgerActivityCopy(), holds: farmHoldCopy(), terms: localizedPolicySections('terms') }))))

  expect(strings(de)).not.toEqual(strings(en))
  expect(strings(nl)).not.toEqual(strings(en))
  expect(strings(nl)).not.toEqual(strings(de))
})
