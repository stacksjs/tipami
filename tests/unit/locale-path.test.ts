import { describe, expect, test } from 'bun:test'
import site from '../../config/site'
import { DEFAULT_LOCALE, localeFromPath, localePrefixFor, pathLocalePrefix, SITE_LOCALES, stripLocalePrefix } from '../../resources/lib/locale-path'

describe('locale paths', () => {
  test('follow the configured languages', () => {
    expect(SITE_LOCALES).toEqual(site.i18n.locales)
    expect(DEFAULT_LOCALE).toBe(site.i18n.defaultLocale)
  })

  test('the default language keeps bare paths, the others are prefixes', () => {
    expect(localePrefixFor('en')).toBe('')
    expect(localePrefixFor('de')).toBe('/de')
    expect(localePrefixFor('nl')).toBe('/nl')
    expect(localePrefixFor('fr')).toBe('')
    expect(localePrefixFor(undefined)).toBe('')
  })

  test('read the language a path is in', () => {
    expect(localeFromPath('/de/track')).toBe('de')
    expect(localeFromPath('/nl')).toBe('nl')
    expect(localeFromPath('/track')).toBe(null)
    expect(localeFromPath('/delivery')).toBe(null)
    expect(localeFromPath('/en/track')).toBe(null)
    expect(pathLocalePrefix('/de/places/x')).toBe('/de')
    expect(pathLocalePrefix('/places/x')).toBe('')
  })

  test('strip any language segment, the default one too', () => {
    expect(stripLocalePrefix('/de/orders')).toBe('/orders')
    expect(stripLocalePrefix('/en/orders?x=1')).toBe('/orders?x=1')
    expect(stripLocalePrefix('/nl')).toBe('/')
    expect(stripLocalePrefix('/delivery')).toBe('/delivery')
  })

  test('no view or script hard-codes the language list or the default language prefix', async () => {
    const { Glob } = await import('bun')
    const offenders: string[] = []
    for (const file of new Glob('{resources,app}/**/*.{ts,stx}').scanSync('.')) {
      if (file.includes('/native/') || file.endsWith('lib/locale-path.ts'))
        continue
      const source = await Bun.file(file).text()
      if (/===\s*'en'\s*\?\s*''|\(\?:(?:en\|)?de\|nl\)|\\\/\(de\|nl\)|\['en', 'de', 'nl'\]\.map/.test(source))
        offenders.push(file)
    }
    expect(offenders).toEqual([])
  })
})
