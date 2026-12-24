import { expect, test } from 'bun:test'
import { say } from '../../resources/functions/i18n'
import { localePrefix } from '../../resources/functions/local-path'

test('storefront copy follows active page and component dictionaries through navigation', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const shared = { dataset: { locale: 'de', i18nStrings: '{"save":"Speichern","retry":"Erneut versuchen"}' } }
  const page = { dataset: { i18nStrings: '{"save":"Adresse speichern"}' } }
  const holders = [shared, page, { dataset: { i18nStrings: 'invalid' } }]
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      getElementById: () => holders[0],
      querySelectorAll: () => holders,
    } })
    expect(localePrefix()).toBe('/de')
    expect(say('retry', 'Retry')).toBe('Erneut versuchen')
    expect(say('save', 'Save')).toBe('Adresse speichern')
    page.dataset.i18nStrings = '{"save":"Liste speichern"}'
    expect(say('save', 'Save')).toBe('Liste speichern')
    holders.splice(0, holders.length, { dataset: { locale: 'nl', i18nStrings: '{"retry":"Opnieuw proberen"}' } })
    expect(localePrefix()).toBe('/nl')
    expect(say('retry', 'Retry')).toBe('Opnieuw proberen')
    expect(say('save', 'Save')).toBe('Save')
    expect(say('constructor', 'Unknown')).toBe('Unknown')
  }
  finally {
    if (previous)
      Object.defineProperty(globalThis, 'document', previous)
    else
      Reflect.deleteProperty(globalThis, 'document')
  }
})
