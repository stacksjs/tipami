import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import mobile from '../../config/mobile'
import site from '../../config/site'

const association = JSON.parse(readFileSync('public/.well-known/apple-app-site-association', 'utf8'))
const iosPaths: string[] = association.applinks.details[0].components.map((entry: { '/': string }) => entry['/'])
const androidPaths = mobile.android.appLinks[0]!.paths.map(path => new RegExp(`^${path.pattern}$`))
const glob = (path: string) => new RegExp(`^${path.replace(/\*/g, '.*')}$`)
const screens = Object.keys(mobile.ios.nativeScreens).map(path => new RegExp(`^${path.replace(/:\w+/g, '[^/]+')}$`))

const links = ['/places/nonna-pia', '/track', '/t/abc123', '/rate', '/lists/date-night', '/discover']
const addresses = site.i18n.locales.flatMap(locale => links.map(path => locale === site.i18n.defaultLocale ? path : `/${locale}${path}`))

describe('a shared link opens the app', () => {
  test.each(addresses)('%s on iOS, on Android, and on a screen', (address) => {
    expect(iosPaths.some(path => glob(path).test(address))).toBe(true)
    expect(androidPaths.some(path => path.test(address))).toBe(true)
    expect(screens.some(path => path.test(address))).toBe(true)
  })

  test('a page the app has no screen for stays in the browser', () => {
    for (const address of ['/terms', '/de/terms', '/manage', '/']) {
      expect(iosPaths.some(path => glob(path).test(address))).toBe(false)
      expect(androidPaths.some(path => path.test(address))).toBe(false)
    }
  })
})
