import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 568, mobile: true } })
const { cdp } = browser
const input = '[data-testid="search-hub-input"]'
const results = '[data-testid="search-hub-live"]'
const retry = `${results} button`

async function search(term: string) {
  await click(cdp, input)
  await cdp.evaluate(`document.querySelector('${input}').select()`)
  await cdp.send('Input.insertText', { text: term })
}

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const fixture = { calls: [], recovered: false };
      window.searchFixture = fixture;
      const suggestions = (name, slug) => Response.json({ data: {
        places: [{ name, slug, icon: 'restaurant-01' }],
        dishes: [{ name: name + ' dish', businessSlug: slug, businessName: name, icon: 'restaurant-01' }],
      } });
      window.fetch = async (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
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
  console.log('Storefront search clears stale suggestions and recovers in English, German, and Dutch.')
}
finally {
  await browser.close()
}
