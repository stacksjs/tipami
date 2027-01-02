import type { Cdp } from '@stacksjs/testing/browser'
import { strict as assert } from 'node:assert'
import { click, waitFor } from '@stacksjs/testing/browser'

const selectMarket = '#coverage-market'
const coverage = 'section[aria-labelledby=courier-coverage]'
const roster = `${coverage} ul[aria-label]`
const la = 'los-angeles'
const nrw = 'nordrhein-westfalen'

export async function verifyMarketplaceCoverage(cdp: Cdp, origin: string, signIn: () => Promise<void>) {
  const url = (locale: string, market?: string) => '/marketplace?' + new URLSearchParams({
    section: 'coverage', locale, ...(market ? { market } : {}),
  })
  const selected = (name: string) => waitFor(() => cdp.evaluate<boolean>(
    `document.querySelector('${selectMarket}')?.selectedOptions[0]?.textContent.trim() === ${JSON.stringify(name)}`),
  15_000, { label: `Courier Coverage selects ${name}` })
  const currentMarket = () => cdp.evaluate<string | null>('new URLSearchParams(location.search).get("market")')
  const rosaAction = (action: string) => waitFor(() => cdp.evaluate<boolean>(
    `Boolean(document.querySelector('${roster} button[aria-label="${action} Rosa Delgado"]'))`),
  12_000, { label: `Los Angeles courier Rosa Delgado has the ${action} action` })
  async function choose(name: string) {
    assert(await cdp.evaluate<boolean>(`(() => {
      const field = document.querySelector('${selectMarket}');
      const option = Array.from(field.options).find(entry => entry.textContent.trim() === ${JSON.stringify(name)});
      if (!option) return false;
      field.value = option.value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`), 'The market is in the authorized roster')
  }

  await cdp.send('Page.navigate', { url: origin + url('en') })
  // Without a market in the URL the page opens on the first one in the roster,
  // whichever city that is once another region launches.
  const firstMarket = await waitFor(() => cdp.evaluate<string | null>(
    `document.querySelector('${selectMarket} option[value]:not([value=""])')?.textContent.trim() ?? null`),
  15_000, { label: 'Courier Coverage lists its markets' })
  await selected(firstMarket)
  assert.equal(await currentMarket(), null)
  await choose('Los Angeles')
  await rosaAction('Remove courier')
  assert.equal(await currentMarket(), la)
  await choose('Nordrhein-Westfalen')
  await rosaAction('Assign courier')
  assert.equal(await currentMarket(), nrw, 'The selected market is shareable')

  await cdp.evaluate('history.back()')
  await selected('Los Angeles')
  await rosaAction('Remove courier')
  assert.equal(await currentMarket(), la)
  await cdp.evaluate('history.forward()')
  await selected('Nordrhein-Westfalen')
  await rosaAction('Assign courier')

  await click(cdp, '.marketplace-language[lang=de]')
  await waitFor(() => cdp.evaluate(`document.querySelector('${coverage}')?.closest('[lang]')?.lang === 'de'`), 15_000)
  await selected('Nordrhein-Westfalen')
  assert.equal(await currentMarket(), nrw)
  const beforeReload = await cdp.evaluate<number>('performance.timeOrigin')
  await cdp.send('Page.reload')
  await waitFor(() => cdp.evaluate<boolean>(`performance.timeOrigin > ${beforeReload}`),
    15_000, { label: 'the coverage page loads a new document' })
  await selected('Nordrhein-Westfalen')
  assert.equal(await currentMarket(), nrw)

  await cdp.send('Page.navigate', { url: origin + url('en', 'unavailable-market') })
  await waitFor(() => cdp.evaluate(`document.querySelector('${selectMarket} option[value="${la}"]')
    && document.querySelector('${selectMarket}').value === ''
    && document.querySelector('${coverage} [role=status]')?.innerText.includes('This market is unavailable')`),
    15_000, { label: 'an unavailable market does not substitute another market' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${roster}'))`), false)
  await choose('Los Angeles')
  await rosaAction('Remove courier')
  assert.equal(await currentMarket(), la)

  // Only a seeded run owns the roster. A courier can start a hosted pickup at any moment.
  if (new URL(origin).hostname === '127.0.0.1')
    await verifySeededPickupSupport(cdp, origin)

  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (resource, options) => {
        const path = new URL(resource instanceof Request ? resource.url : resource, location.href).pathname;
        if (path !== '/api/admin/courier-coverage' || !sessionStorage.getItem('deny-coverage-once'))
          return original(resource, options);
        sessionStorage.removeItem('deny-coverage-once');
        const headers = new Headers(options?.headers);
        headers.delete('Authorization');
        const response = await original(resource, { ...options, credentials: 'omit', headers });
        window.coverageDeniedStatus = response.status;
        return response;
      };
    })()`,
  })
  await cdp.evaluate(`sessionStorage.setItem('deny-coverage-once', '1')`)
  const requested = url('de', nrw)
  await cdp.send('Page.navigate', { url: origin + requested })
  await waitFor(() => cdp.evaluate('window.coverageDeniedStatus === 401'), 15_000, { label: 'the real coverage API denies an expired session' })
  const signInLink = '.marketplace-shell [role=alert] a[href^="/login?"]'
  const href = await waitFor(() => cdp.evaluate<string | null>(`document.querySelector('${signInLink}')?.getAttribute('href') ?? null`), 10_000)
  assert.equal(new URL(href, origin).searchParams.get('next'), requested)
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${roster}'))`), false)
  await cdp.send('Network.clearBrowserCookies', {})
  await click(cdp, signInLink)
  await signIn()
  await selected('Nordrhein-Westfalen')
  assert.equal(await currentMarket(), nrw)
  console.log('Marketplace retains the authorized courier market through history, language, reload, and sign-in, and hides actions for an unavailable market.')
}

async function verifySeededPickupSupport(cdp: Cdp, origin: string) {
  const pickup = '[data-assignment-id]'
  for (const [locale, order, support, release] of [
    ['en', 'Order', 'View order support', 'Release assignment'],
    ['de', 'Bestellung', 'Bestellsupport öffnen', 'Zuweisung aufheben'],
    ['nl', 'Bestelling', 'Bestelhulp bekijken', 'Toewijzing opheffen'],
  ] as const) {
    if (locale !== 'en') {
      await click(cdp, '.marketplace-language[lang=' + locale + ']')
      await waitFor(() => cdp.evaluate(`document.querySelector('${pickup}')?.closest('[lang]')?.lang === '${locale}'`), 15_000)
    }
    const waiting = await cdp.evaluate<Array<{ id: string, text: string, link: string, support: string, release: string }>>(`
      Array.from(document.querySelectorAll('${pickup}'), row => ({
        id: row.dataset.assignmentId,
        text: row.querySelector('p').innerText,
        link: row.querySelector('a')?.getAttribute('href') ?? '',
        support: row.querySelector('a')?.textContent.trim() ?? '',
        release: row.querySelector('button')?.textContent.trim() ?? '',
      }))`)
    assert(waiting.length > 0, 'The seeded market has a pickup awaiting its courier')
    for (const row of waiting) {
      const reference = row.text.match(new RegExp(order + ' #(\\d+)'))
      assert(reference)
      assert.equal(row.link, '/marketplace?section=orderSupport&locale=' + locale + '&orderId=' + reference[1])
      assert(row.support.includes(support) && row.support.includes(reference[0]), 'The support link names the order')
      assert(row.release.includes(release) && row.release.includes(reference[0]), 'The release button names the affected order')
    }
    const first = waiting[0]!
    const orderId = new URL(first.link, origin).searchParams.get('orderId')
    const assignment = `[data-assignment-id="${first.id}"]`
    await click(cdp, assignment + ' a')
    await waitFor(() => cdp.evaluate<boolean>(`(() => {
      const query = new URLSearchParams(location.search);
      const input = document.querySelector('#marketplace-support-order');
      return query.get('section') === 'orderSupport' && query.get('orderId') === '${orderId}'
        && input?.closest('[lang]')?.lang === '${locale}' && input.value === '${orderId}'
        && performance.getEntriesByType('resource').some(entry => {
          const url = new URL(entry.name);
          return url.pathname === '/api/admin/issues' && url.searchParams.get('orderId') === '${orderId}' && entry.responseStatus === 200;
        });
    })()`), 15_000, { label: 'The assignment opens support for its order in ' + locale })
    await cdp.evaluate('history.back()')
    await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('${assignment} a')?.getAttribute('href') === ${JSON.stringify(first.link)}`),
      15_000, { label: 'Reading support leaves the courier assignment intact' })
    assert.equal(await cdp.evaluate('new URLSearchParams(location.search).get("market")'), la)
  }
  console.log('Waiting pickups link to the correct support records in English, German and Dutch without releasing the courier.')
}
