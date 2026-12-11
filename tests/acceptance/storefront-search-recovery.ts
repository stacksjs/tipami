import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 568, mobile: true } })
const { cdp } = browser
const input = '[data-testid="search-hub-input"]'
const results = '[data-testid="search-hub-live"]'
const retry = `${results} button`

async function search(term: string, selector = input) {
  await click(cdp, selector)
  await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).select()`)
  await cdp.send('Input.insertText', { text: term })
}

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const fixture = { calls: [], discover: [], recovered: false };
      window.searchFixture = fixture;
      const suggestions = (name, slug) => Response.json({ data: {
        places: [{ name, slug, icon: 'restaurant-01' }],
        dishes: [{ name: name + ' dish', businessSlug: slug, businessName: name, icon: 'restaurant-01' }],
      } });
      window.fetch = async (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (url.pathname === '/api/businesses' && url.searchParams.has('q')) {
          const response = await request(resource, options);
          fixture.discover.push({ term: url.searchParams.get('q'), maxEta: url.searchParams.get('max_eta'), status: response.status });
          return response;
        }
        if (url.pathname !== '/api/search/typeahead')
          return request(resource, options);
        const term = url.searchParams.get('q');
        fixture.calls.push(term);
        if (term === 'Soup')
          return suggestions('Soup Kitchen', 'soup-kitchen');
        if (term === 'Pizza') {
          if (fixture.recovered)
            return suggestions('Pizza Kitchen', 'pizza-kitchen');
          await new Promise(resolve => { fixture.fail = resolve; });
          if (document.documentElement?.lang === 'de')
            throw new TypeError('Fixture transport disconnected');
          return new Response(null, { status: 503 });
        }
        await new Promise(resolve => { fixture.release = resolve; });
        return suggestions('Pasta Kitchen', 'pasta-kitchen');
      };
    })()`,
  })

  for (const [prefix, lang, message, retryLabel] of [
    ['', 'en', 'Search suggestions are unavailable.', 'Try again'],
    ['/de', 'de', 'Suchvorschläge sind derzeit nicht verfügbar.', 'Erneut versuchen'],
    ['/nl', 'nl', 'Zoeksuggesties zijn tijdelijk niet beschikbaar.', 'Opnieuw proberen'],
  ] as const) {
    await cdp.send('Page.navigate', { url: `${origin}${prefix}/search` })
    await waitFor(() => cdp.evaluate(`document.documentElement?.lang === ${JSON.stringify(lang)} && Boolean(document.querySelector('${input}'))`), 15_000, { label: `${lang} search opens` })
    await search('Soup')
    await waitFor(() => cdp.evaluate(`document.querySelector('${results}')?.textContent.includes('Soup Kitchen dish')`), 10_000, { label: `${lang} receives the first suggestions` })
    await search('Pizza')
    await waitFor(() => cdp.evaluate('typeof window.searchFixture?.fail === "function"'), 10_000, { label: `${lang} requests the latest suggestions` })
    await cdp.evaluate('window.searchFixture.fail()')
    await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    assert.equal(await cdp.evaluate(`document.querySelector('${results}')?.textContent.includes('Soup Kitchen')`), false, `${lang} does not show suggestions for the previous query after a failed request`)
    const errorText = await waitFor(() => cdp.evaluate<string>(`document.querySelector('${results} [role=status]')?.textContent.trim()`), 10_000, { label: `${lang} unavailable message` })
    assert.equal(errorText, message)
    assert.equal(await cdp.evaluate(`document.querySelector('${retry}')?.textContent.trim()`), retryLabel)
    assert.ok(await cdp.evaluate(`Array.from(document.querySelectorAll('${results} a')).some(link => new URL(link.href).searchParams.get('q') === 'Pizza')`), 'Full search is still available')

    await cdp.evaluate('window.searchFixture.recovered = true')
    await click(cdp, { selector: retry, text: retryLabel })
    await waitFor(() => cdp.evaluate(`document.querySelector('${results}')?.textContent.includes('Pizza Kitchen dish')`), 10_000, { label: `${lang} retries the same query` })

    await search('Pasta')
    await waitFor(() => cdp.evaluate('typeof window.searchFixture?.release === "function"'), 10_000, { label: `${lang} captures a delayed old query` })
    await search('Soup')
    await waitFor(() => cdp.evaluate(`document.querySelector('${results}')?.textContent.includes('Soup Kitchen dish')`), 10_000, { label: `${lang} shows the current query first` })
    await cdp.evaluate('window.searchFixture.release()')
    await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    assert.equal(await cdp.evaluate(`document.querySelector('${results}')?.textContent.includes('Pasta Kitchen')`), false)
  }

  for (const mobile of [false, true]) {
    const width = mobile ? 320 : 1280
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 720, deviceScaleFactor: 1, mobile })
    await cdp.send('Page.navigate', { url: `${origin}/` })
    const headerInput = mobile ? '.mobile-search-sheet input[type="search"]' : '.storefront-header-input'
    if (mobile)
      await click(cdp, 'button.header-icon-pill:has(.i-hugeicons-search-01)')
    const group = mobile ? '.mobile-search-sheet' : '#header-search-typeahead'
    const hasSuggestion = (name: string) => cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('${group} .header-typeahead-row')).some(row => row.getClientRects().length && row.textContent.trim() === ${JSON.stringify(name)})`)
    const expanded = () => cdp.evaluate<string>(`document.querySelector(${JSON.stringify(headerInput)}).getAttribute('aria-expanded')`)

    await search('Soup', headerInput)
    await waitFor(() => hasSuggestion('Soup Kitchen'), 10_000, { label: `${width}px header shows the first suggestions` })
    await search('Pasta', headerInput)
    await waitFor(() => cdp.evaluate('typeof window.searchFixture?.release === "function"'), 10_000, { label: `${width}px header requests the new query` })
    assert.equal(await hasSuggestion('Soup Kitchen'), false, `${width}px header must hide the old suggestions while the new request is pending`)
    if (!mobile)
      assert.equal(await expanded(), 'false')
    await cdp.evaluate('window.searchFixture.release()')
    await waitFor(() => hasSuggestion('Pasta Kitchen'), 10_000, { label: `${width}px header shows the new suggestions` })
    if (!mobile)
      assert.equal(await expanded(), 'true')
  }
  console.log('Storefront search clears stale suggestions on mobile and desktop and recovers in English, German, and Dutch.')

  await cdp.send('Page.navigate', { url: `${origin}/discover?region=los-angeles&maxEta=30&q=Il+Moro` })
  const fastFilter = '[data-testid="filter-pill-eta"]'
  const listing = '[data-discover-slug="il-moro"]'
  const filteredSearches = () => cdp.evaluate<number>(`window.searchFixture?.discover.filter(read => read.term === 'Il Moro' && read.maxEta === '30' && read.status === 200).length ?? 0`)
  await waitFor(filteredSearches, 15_000, { label: 'Discover searches the full catalog with the delivery-speed filter' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(listing)}))`), false, 'Fast delivery excludes this directory listing')
  await click(cdp, fastFilter)
  await waitFor(() => cdp.evaluate(`window.searchFixture?.discover.some(read => read.term === 'Il Moro' && read.maxEta === null && read.status === 200)`), 10_000, { label: 'Clearing the filter searches the full catalog again with the same query' })
  await waitFor(() => cdp.evaluate(`document.querySelector(${JSON.stringify(listing)})?.textContent.includes('Il Moro')`), 10_000, { label: 'The broadened search displays the real listing outside the initial catalog page' })
  await click(cdp, fastFilter)
  await waitFor(async () => await filteredSearches() === 2, 10_000, { label: 'Restoring the filter searches again with the same query' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(listing)}))`), false, 'Restoring fast delivery excludes the listing again')
  console.log('Discover found and filtered Il Moro as delivery-speed filters changed without retyping the search.')
}
finally {
  await browser.close()
}
