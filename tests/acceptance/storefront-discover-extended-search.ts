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
  // The first result is rendered with the page. Hydration should reuse it.
  const fastResultsReady = () => cdp.evaluate<boolean>(`(() => {
    const count = document.querySelector('.discover-results-heading');
    return document.readyState === 'complete'
      && document.querySelector('.discover-query input')?.value === 'Il Moro'
      && document.querySelector('${fastFilter}')?.getAttribute('aria-pressed') === 'true'
      && count?.getAttribute('aria-busy') === 'false'
      && parseInt(count.textContent.trim(), 10) === 0;
  })()`)
  await waitFor(fastResultsReady, 15_000, { label: 'Discover opens with the query and delivery-speed filter applied' })
  assert.equal(await filteredSearches(), 0, 'The server-rendered search is reused')
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(listing)}))`), false, 'Fast delivery excludes this directory listing')
  await click(cdp, fastFilter)
  await waitFor(() => cdp.evaluate(`window.discoverSearches?.some(read => read.term === 'Il Moro' && read.maxEta === null && read.status === 200)`), 10_000, { label: 'Clearing the filter searches the full catalog again with the same query' })
  await waitFor(() => cdp.evaluate(`document.querySelector(${JSON.stringify(listing)})?.textContent.includes('Il Moro')`), 10_000, { label: 'The broadened search displays the real listing outside the initial catalog page' })
  await click(cdp, fastFilter)
  await waitFor(async () => await filteredSearches() === 1 && await fastResultsReady(), 10_000, { label: 'Restoring the filter searches again with the same query' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(listing)}))`), false, 'Restoring fast delivery excludes the listing again')
  console.log('Discover found and filtered Il Moro as delivery-speed filters changed without retyping the search.')

  const ingredient = 'Mettwurstchen'
  const restaurant = 'zur-schwebenden-laterne'
  const result = await fetch(`${origin}/api/businesses?q=${ingredient}&lat=51.2562&lng=7.1508&radius=35000`)
  assert.equal(result.status, 200)
  const { data } = await result.json() as { data: { slug: string, matchingDishes: { name: string }[] }[] }
  const confirmed = data.find(place => place.slug === restaurant)
  assert(confirmed?.matchingDishes.some(dish => dish.name === 'Bergische Kartoffelsuppe'), 'Discover API matches the ingredient in the dish description')

  await cdp.send('Page.navigate', { url: `${origin}/discover?region=wuppertal&q=${ingredient}` })
  const ingredientCard = `[data-discover-slug="${restaurant}"]`
  await waitFor(() => cdp.evaluate(`document.querySelector(${JSON.stringify(ingredientCard)})?.textContent.includes('Zur Schwebenden Laterne')`),
    15_000, { label: 'Discover displays the restaurant returned for a dish description' })
  assert.equal(await cdp.evaluate(`document.querySelectorAll(${JSON.stringify(ingredientCard)}).length`), 1)
  assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(ingredientCard + ' a.listing-link')})?.getAttribute('href')`), `/places/${restaurant}`)

  const mapButton = 'button[aria-controls="discover-map-panel"]'
  await click(cdp, mapButton)
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('.discover-place-marker[aria-label="Zur Schwebenden Laterne"]'))`),
    15_000, { label: 'the ingredient match appears on the Discover map' })
  await click(cdp, mapButton)

  await click(cdp, '.discover-query button')
  await click(cdp, '.discover-query input')
  await cdp.send('Input.insertText', { text: 'NoSuchDishZ9' })
  await waitFor(() => cdp.evaluate(`window.discoverSearches?.some(read => read.term === 'NoSuchDishZ9' && read.status === 200)`),
    15_000, { label: 'replacing the ingredient issues another directory search' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(ingredientCard)}))`), false)
  console.log('Discover found Zur Schwebenden Laterne once when searching for an unaccented ingredient in a dish description.')
}
finally {
  await browser.close()
}
