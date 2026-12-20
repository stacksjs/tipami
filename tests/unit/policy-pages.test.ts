import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { enterRequestScope, installRequestScope } from '@stacksjs/config'
import { processDirectives } from '@stacksjs/stx'

installRequestScope()

const root = resolve('resources')

test.each([
  ['en', 'terms', 'Terms of service', 'Availability and changes', 6],
  ['en', 'privacy', 'Privacy policy', 'Changes to this notice', 8],
  ['de', 'terms', 'Nutzungsbedingungen', 'Verfügbarkeit und Änderungen', 6],
  ['de', 'privacy', 'Datenschutzerklärung', 'Änderungen dieser Erklärung', 8],
  ['nl', 'terms', 'Gebruiksvoorwaarden', 'Beschikbaarheid en wijzigingen', 6],
  ['nl', 'privacy', 'Privacybeleid', 'Wijzigingen in dit beleid', 8],
] as const)('compiles the %s %s page with all policy sections', async (locale, page, heading, lastSection, sectionCount) => {
  enterRequestScope(new Request(`https://tipami.test/${locale}/${page}`)).locale = locale
  const filename = resolve(root, 'views', `${page}.stx`)
  const html = await processDirectives(await Bun.file(filename).text(), { __stx_inject_css: false }, filename, {
    root,
    partialsDir: resolve(root, 'partials'),
    componentsDir: resolve(root, 'components'),
    buildMode: 'compile',
    cache: false,
  }, new Set())

  expect(html).toContain(`<html lang="${locale}">`)
  const article = html.match(/<article\b[\s\S]*?<\/article>/)?.[0]
  expect(article).toContain(`>${heading}</h1>`)
  expect(article).toContain(`>${lastSection}</h2>`)
  expect(article?.match(/<section>/g)).toHaveLength(sectionCount)
  // Questions go to the configured support mailbox, never a personal inbox.
  expect(article).toContain('href="mailto:support@tipami.org?subject=Tipami"')
  expect(article).toContain('>support@tipami.org</a>')
  expect(article).not.toContain('stacksjs.com')
})

test.each([
  ['de', '404', 'Diese Seite wurde nicht gefunden - Tipami'],
  ['nl', '500', 'Er ging iets mis aan onze kant - Tipami'],
  ['en', '404', 'We could not find that page - Tipami'],
] as const)('the %s %s page is titled in its language and claims no canonical address', async (locale, page, title) => {
  enterRequestScope(new Request(`https://tipami.test/${locale}/no-such-page`)).locale = locale
  const filename = resolve(root, 'views', 'errors', `${page}.stx`)
  const html = await processDirectives(await Bun.file(filename).text(), { __stx_inject_css: false }, filename, {
    root,
    partialsDir: resolve(root, 'partials'),
    componentsDir: resolve(root, 'components'),
    buildMode: 'compile',
    cache: false,
  }, new Set())

  expect(html).toContain(`<title>${title}</title>`)
  expect(html).not.toContain('rel="canonical"')
  expect(html).not.toContain('rel="alternate" hreflang')
  expect(html).not.toContain('og:url')
  expect(html).toContain('<meta name="robots" content="noindex')
})
