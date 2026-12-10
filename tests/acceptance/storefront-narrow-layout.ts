import { strict as assert } from 'node:assert'
import { launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const width = 320
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width, height: 568, mobile: true } })
const { cdp } = browser

try {
  for (const [locale, path] of [['en', '/'], ['de', '/de'], ['nl', '/nl']] as const) {
    await cdp.send('Page.navigate', { url: origin + path })
    const layout = await waitFor(() => cdp.evaluate<{
      viewport: number
      document: number
      filters: number
      filterContents: number
    } | null>(`(() => {
      const root = document.documentElement;
      const filters = document.querySelector('#dine-out-showcase .overflow-x-auto:has(select)');
      if (root?.lang !== ${JSON.stringify(locale)} || !filters || document.readyState !== 'complete' || document.fonts.status !== 'loaded')
        return null;
      return {
        viewport: root.clientWidth,
        document: root.scrollWidth,
        filters: filters.clientWidth,
        filterContents: filters.scrollWidth,
      };
    })()`), 20_000, { label: `${locale} storefront and Dine out filters` })
    assert.equal(layout.viewport, width, `${locale} storefront uses the phone viewport`)
    assert.equal(layout.document, width, `${locale} storefront fits the phone viewport`)
    assert.ok(layout.filterContents > layout.filters, `${locale} filters can still scroll within their own row`)
    console.log(`${locale} storefront fits ${width}px with independently scrollable Dine out filters.`)
  }
}
finally {
  await browser.close()
}
