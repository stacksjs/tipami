import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(process.env.APP_URL ?? 'http://127.0.0.1:47247').origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } })
const { cdp } = browser

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const searches = [];
      window.discoverSearches = searches;
      window.fetch = async (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        const response = await request(resource, options);
        if (url.pathname === '/api/businesses' && url.searchParams.has('q'))
          searches.push({ term: url.searchParams.get('q'), maxEta: url.searchParams.get('max_eta'), status: response.status });
        return response;
      };
    })()`,
  })
  await cdp.send('Page.navigate', { url: `${origin}/discover?region=los-angeles&maxEta=30&q=Il+Moro` })
  const fastFilter = '[data-testid="filter-pill-eta"]'
  const listing = '[data-discover-slug="il-moro"]'
  const filteredSearches = () => cdp.evaluate<number>(`window.discoverSearches?.filter(read => read.term === 'Il Moro' && read.maxEta === '30' && read.status === 200).length ?? 0`)
  await waitFor(filteredSearches, 15_000, { label: 'Discover searches the full catalog with the delivery-speed filter' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(listing)}))`), false, 'Fast delivery excludes this directory listing')
  await click(cdp, fastFilter)
  await waitFor(() => cdp.evaluate(`window.discoverSearches?.some(read => read.term === 'Il Moro' && read.maxEta === null && read.status === 200)`), 10_000, { label: 'Clearing the filter searches the full catalog again with the same query' })
  await waitFor(() => cdp.evaluate(`document.querySelector(${JSON.stringify(listing)})?.textContent.includes('Il Moro')`), 10_000, { label: 'The broadened search displays the real listing outside the initial catalog page' })
  await click(cdp, fastFilter)
  await waitFor(async () => await filteredSearches() === 2, 10_000, { label: 'Restoring the filter searches again with the same query' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(listing)}))`), false, 'Restoring fast delivery excludes the listing again')
  console.log('Discover found and filtered Il Moro as delivery-speed filters changed without retyping the search.')
}
finally {
  await browser.close()
}
