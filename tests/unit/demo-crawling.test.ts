import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { enterRequestScope, installRequestScope } from '@stacksjs/config'
import { env } from '@stacksjs/env'
import { processDirectives } from '@stacksjs/stx'
import { blocksDemoCrawlers, hasDemoRobotsMeta } from '../../app/Shared/demo-crawling'

test('the shared head must emit both directives in a real robots meta tag', async () => {
  expect(await hasDemoRobotsMeta('<META content="NOFOLLOW, noindex, noarchive" name="robots">')).toBe(true)
  expect(await hasDemoRobotsMeta(await Bun.file('resources/partials/head.stx').text())).toBe(true)
  for (const html of [
    '<!-- <meta name="robots" content="noindex, nofollow"> -->',
    '{{-- <meta name="robots" content="noindex, nofollow"> --}}',
    '<script>const hint = \'<meta name="robots" content="noindex, nofollow">\'</script>',
    '<meta name="description" content="noindex, nofollow">',
    '<meta name="robots" content="noindex">',
    '<meta name="robots" content="noindexing, nofollow">',
    '<meta name="robots" content="index, follow">',
  ])
    expect(await hasDemoRobotsMeta(html)).toBe(false)
})

test('the demo requires a site-wide block for every crawler without exceptions', async () => {
  expect(blocksDemoCrawlers(await Bun.file('public/robots.txt').text())).toBe(true)
  expect(blocksDemoCrawlers('User-Agent: *\r\nDISALLOW: /  # entire demo')).toBe(true)
  for (const rules of [
    '',
    '# User-agent: *\n# Disallow: /',
    'Disallow: /',
    'User-agent: *\nDisallow: /orders',
    'User-agent: ExampleBot\nDisallow: /',
    'User-agent: *\nDisallow: /\nAllow: /places',
    'User-agent: *\nDisallow: /\nUser-agent: ExampleBot\nDisallow:',
  ])
    expect(blocksDemoCrawlers(rules)).toBe(false)
})

test('the shared notice identifies simulated orders only in test mode', async () => {
  const previous = env.TIPAMI_STRIPE_MODE
  const root = resolve('resources')
  const filename = resolve(root, 'views/terms.stx')
  installRequestScope()
  try {
    for (const mode of ['test', 'live', 'test'] as const) {
      env.TIPAMI_STRIPE_MODE = mode
      enterRequestScope(new Request('https://tipami.test/terms')).locale = 'en'
      const html = await processDirectives(await Bun.file(filename).text(), { __stx_inject_css: false }, filename, {
        root,
        partialsDir: resolve(root, 'partials'),
        componentsDir: resolve(root, 'components'),
        buildMode: 'compile',
        cache: false,
      }, new Set())
      expect(html).toContain('class="storefront-header"')
      expect(html.includes('data-demo-notice')).toBe(mode === 'test')
      expect(html.includes('Orders are simulated.')).toBe(mode === 'test')
    }
  }
  finally {
    env.TIPAMI_STRIPE_MODE = previous
  }
})
