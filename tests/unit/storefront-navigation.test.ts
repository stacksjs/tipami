import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { enterRequestScope, installRequestScope } from '@stacksjs/config'
import { processDirectives } from '@stacksjs/stx'

installRequestScope()

const root = resolve('resources')

/** A real storefront page, rendered as the server sends it, in one language. */
async function renderPage(locale: 'en' | 'de' | 'nl'): Promise<{ header: string, footer: string }> {
  const prefix = locale === 'en' ? '' : `/${locale}`
  enterRequestScope(new Request(`https://tipami.test${prefix}/terms`)).locale = locale
  const filename = resolve(root, 'views', 'terms.stx')
  const html = await processDirectives(await Bun.file(filename).text(), { __stx_inject_css: false }, filename, {
    root,
    partialsDir: resolve(root, 'partials'),
    componentsDir: resolve(root, 'components'),
    buildMode: 'compile',
    cache: false,
  }, new Set())
  const header = html.match(/<header class="storefront-header"[\s\S]*?<\/header>/)?.[0]
  const footer = html.match(/<footer\b[^>]*storefront-footer[\s\S]*?<\/footer>/)?.[0]
  if (!header || !footer)
    throw new Error('The page rendered without its header or footer')
  return { header, footer }
}

function links(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map(match => match[1]!)
}

describe('storefront navigation', () => {
  test.each(['en', 'de', 'nl'] as const)('the top bar stays short and the footer carries the rest (%s)', async (locale) => {
    const prefix = locale === 'en' ? '' : `/${locale}`
    const { header, footer } = await renderPage(locale)
    const top = links(header)
    const bottom = links(footer)

    // The header is for finding food: no farm shares, no partner sign-up, no read-aloud control.
    expect(top.some(href => href.endsWith('/partner'))).toBe(false)
    expect(top.some(href => href.endsWith('/shares'))).toBe(false)
    expect(header).not.toContain('read-aloud-btn')

    for (const path of ['/shares', '/home-kitchens', '/partner', '/discover?rescue=1'])
      expect(bottom).toContain(`${prefix}${path}`)
  })
})
