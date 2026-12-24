import { afterEach, describe, expect, test } from 'bun:test'
import { placePath } from '../../resources/functions/activity'
import { localePrefix, localPath } from '../../resources/functions/local-path'
import { installTemplateDom } from '../support/template-dom'

/** Links a script builds, in the language of the page. */
installTemplateDom()

afterEach(() => {
  document.documentElement.lang = ''
})

describe('localPath', () => {
  test.each([['de', '/de'], ['nl', '/nl'], ['en', ''], ['', '']])('puts a %s page\'s language in front', (lang, prefix) => {
    document.documentElement.lang = lang
    expect(localePrefix()).toBe(prefix)
    expect(localPath('/track?code=abc&tip=1')).toBe(`${prefix}/track?code=abc&tip=1`)
    expect(localPath('/')).toBe(`${prefix}/`)
    expect(placePath('hof & co')).toBe(`${prefix}/places/hof%20%26%20co`)
  })

  test('a path that names a language gets this page\'s, once', () => {
    document.documentElement.lang = 'de'
    expect(localPath('/de/track?code=1')).toBe('/de/track?code=1')
    expect(localPath('/nl/orders')).toBe('/de/orders')
    expect(localPath('/en?x=1')).toBe('/de/?x=1')
    expect(localPath('/delivery')).toBe('/de/delivery')
  })

  test('leaves alone what is not a page of this site', () => {
    document.documentElement.lang = 'de'
    for (const address of ['', '#order-help', 'https://dashboard.tipami.org/marketplace', '//elsewhere.test/x', 'tel:+4930'])
      expect(localPath(address)).toBe(address)
  })
})
