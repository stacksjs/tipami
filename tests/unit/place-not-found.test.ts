import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { enterRequestScope, installRequestScope } from '@stacksjs/config'
import { processDirectives } from '@stacksjs/stx'
import { refreshDatabase } from '../support/database'

installRequestScope()
refreshDatabase()

const root = resolve('resources')

test('an unlisted place answers with the light not-found page, not an empty restaurant', async () => {
  enterRequestScope(new Request('https://tipami.test/de/places/no-such-place')).locale = 'de'
  const filename = resolve(root, 'views/places/[slug].stx')
  let status = 200
  const html = await processDirectives(await Bun.file(filename).text(), {
    __stx_inject_css: false,
    params: { slug: 'no-such-place' },
    setResponseStatus: (code: number) => { status = code },
  }, filename, {
    root,
    partialsDir: resolve(root, 'partials'),
    componentsDir: resolve(root, 'components'),
    buildMode: 'compile',
    cache: false,
  }, new Set())

  expect(status).toBe(404)
  expect(html).toContain('Diese Seite wurde nicht gefunden')
  expect(html).toContain('href="/de/discover"')
  expect(html).not.toContain('rel="canonical"')
  // What the menu, basket and reservation code needs is not sent for a place that is not there.
  expect(html).not.toContain('id="menu"')
  expect(html).not.toContain('ts-maps')
  expect(html.length).toBeLessThan(400_000)
})
