import { describe, expect, test } from 'bun:test'
import { Glob } from 'bun'

/*
 * Every literal translation key the code asks for exists in every language,
 * and the three languages carry exactly the same keys.
 *
 * A missing key does not fail loudly: `t()` answers with the key's own name
 * and `say()` with its English fallback, so a German page quietly shows
 * `nav.saved` or English. This scan is what notices.
 */

const LOCALES = ['en', 'de', 'nl'] as const
const SOURCE_ROOTS = ['resources', 'app', 'routes']

type Messages = Map<string, unknown>

function flatten(value: unknown, prefix = '', out: Messages = new Map()): Messages {
  for (const [key, child] of Object.entries((value ?? {}) as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (child && typeof child === 'object' && !Array.isArray(child))
      flatten(child, path, out)
    else
      out.set(path, child)
  }
  return out
}

async function loadLocale(locale: string): Promise<Messages> {
  return flatten(Bun.YAML.parse(await Bun.file(`locales/${locale}.yml`).text()))
}

/**
 * `t('a.b')`, `copy.t('a.b', …)`, `say('a.b', 'English')`, `translateFor('a.b', …)`:
 * a whole literal key as the first argument. A key built by concatenation
 * (`'merchant_connect.' + state`) is not a literal and is not checked here.
 */
const KEY_CALL = /(?<![\w$])(?:t|say|translateFor|te)\(\s*(['"`])([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)\1\s*[,)]/g

async function referencedKeys(): Promise<Map<string, string>> {
  const keys = new Map<string, string>()
  for (const root of SOURCE_ROOTS) {
    for await (const file of new Glob(`${root}/**/*.{stx,ts}`).scan('.')) {
      const source = await Bun.file(file).text()
      for (const match of source.matchAll(KEY_CALL)) {
        if (!keys.has(match[2]!))
          keys.set(match[2]!, file)
      }
    }
  }
  return keys
}

describe('locale keys', () => {
  test('en, de and nl carry identical key sets', async () => {
    const [en, de, nl] = await Promise.all(LOCALES.map(loadLocale))
    const english = [...en!.keys()].sort()
    expect([...de!.keys()].sort()).toEqual(english)
    expect([...nl!.keys()].sort()).toEqual(english)
  })

  test('every message is non-empty text', async () => {
    for (const locale of LOCALES) {
      const empty = [...(await loadLocale(locale))].filter(([, value]) => typeof value !== 'string' || !value.trim()).map(([key]) => key)
      expect({ locale, empty }).toEqual({ locale, empty: [] })
    }
  })

  test('every literal key the code asks for exists in every locale', async () => {
    const [keys, ...messages] = await Promise.all([referencedKeys(), ...LOCALES.map(loadLocale)])
    expect(keys.size).toBeGreaterThan(500)
    for (const [index, locale] of LOCALES.entries()) {
      const missing = [...keys].filter(([key]) => !messages[index]!.has(key)).map(([key, file]) => `${key} (${file})`)
      expect({ locale, missing }).toEqual({ locale, missing: [] })
    }
  })

  /*
   * `say()` reads only the strings a page ships in its data-i18n-strings
   * holders. A key the store's scripts ask for but the place page does not
   * ship falls back to English on a German page, which no other test sees.
   */
  test('the place page ships every string its storefront scripts say', async () => {
    const read = (path: string) => Bun.file(path).text()
    const shipped = new Set<string>()
    for (const page of ['resources/views/places/[slug].stx', 'resources/partials/chrome.stx']) {
      for (const match of (await read(page)).matchAll(/^\s*'([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)':\s*t\(/gm))
        shipped.add(match[1]!)
    }
    const missing: string[] = []
    const storefrontScripts = [
      'resources/functions/cart.ts',
      'resources/lib/cart/basket.ts',
      'resources/lib/cart/checkout.ts',
      'resources/lib/cart/core.ts',
      'resources/lib/cart/dish.ts',
      'resources/lib/cart/offers.ts',
      'resources/lib/cart/placement.ts',
      'resources/lib/cart/timing.ts',
      'resources/functions/place-page.ts',
      'resources/lib/place-copy.ts',
      'resources/partials/place-body.stx',
      'resources/components/PlaceReviews.stx',
      'resources/components/PlaceSharePlans.stx',
      'resources/views/places/[slug].stx',
      // Loaded by the header on demand: its words ship with chrome.stx.
      'resources/lib/header-notifications.ts',
    ]
    for (const file of storefrontScripts) {
      for (const match of (await read(file)).matchAll(/\bsay\(\s*(['"])([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)\1/g)) {
        if (!shipped.has(match[2]!))
          missing.push(`${match[2]} (${file})`)
      }
    }
    expect(missing).toEqual([])
  })

  /*
   * Keys built at run time, which the literal scan above cannot see: the
   * permission prompts the phone apps are built with (config/mobile.ts reads
   * `permissions.<key>` from each locale), and the refusal codes the API turns
   * into `<section>.<code>` messages. Each list is read from the code that
   * defines it, so a new code without a message fails here.
   */
  test('permission prompts and refusal codes have a message in every language', async () => {
    const read = (path: string) => Bun.file(path).text()
    const quoted = (text: string) => [...text.matchAll(/'([a-z_]+)'/g)].map(match => match[1]!)
    const union = async (path: string, name: string) => {
      const declared = new RegExp(`type ${name} = ([^\\n]+)`).exec(await read(path))?.[1]
      expect({ path, name, declared: Boolean(declared) }).toEqual({ path, name, declared: true })
      return quoted(declared!)
    }

    const mobile = await read('config/mobile.ts')
    const permissionKeys = quoted(/type PermissionCopy = Record<([^,]+),/.exec(mobile)?.[1] ?? '')
    expect(permissionKeys.length).toBeGreaterThanOrEqual(4)

    const photoCalls = new Set<string>()
    for (const root of SOURCE_ROOTS) {
      for await (const file of new Glob(`${root}/**/*.ts`).scan('.')) {
        for (const match of (await read(file)).matchAll(/new PhotoRefused\(\d+,([^)]*)\)/g))
          // The code argument, possibly a ternary; a string it is compared with is not a code.
          [...match[1]!.matchAll(/(?<![=!]==\s*)'([a-z_]+)'/g)].forEach(code => photoCalls.add(code[1]!))
      }
    }
    expect(photoCalls.size).toBeGreaterThan(0)

    const expected = [
      ...permissionKeys.map(key => `permissions.${key}`),
      ...(await union('app/Actions/Courier/pings.ts', 'PingRefusal')).map(code => `courier_ping.${code}`),
      ...(await union('app/Actions/Order/activity-push.ts', 'ActivityRefusal')).map(code => `order_activity.${code}`),
      ...[...photoCalls].map(code => `order_photos.${code}`),
    ]
    const messages = await Promise.all(LOCALES.map(loadLocale))
    for (const [index, locale] of LOCALES.entries()) {
      const missing = expected.filter(key => typeof messages[index]!.get(key) !== 'string' || !messages[index]!.get(key))
      expect({ locale, missing }).toEqual({ locale, missing: [] })
    }
  })
})
