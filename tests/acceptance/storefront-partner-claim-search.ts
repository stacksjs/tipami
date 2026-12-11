import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const site = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247')
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 })
const input = '[data-testid="partner-claim-search"]'
const hub = '[data-testid="partner-claim-hub"]'
const suggestsAdding = () => cdp.evaluate(`document.querySelector('${hub}')?.textContent.includes('No listings match your search.')`)

async function search(term: string) {
  await click(cdp, input)
  await cdp.evaluate(`document.querySelector('${input}').select()`)
  await cdp.send('Input.insertText', { text: term })
}

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const fixture = window.claimSearchFixture = { attempts: 0, aborted: false, release: null };
      window.fetch = (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (url.pathname !== '/api/claims/search')
          return request(resource, options);
        const term = url.searchParams.get('q');
        if (term === 'Il Moro') {
          options?.signal?.addEventListener('abort', () => { fixture.aborted = true }, { once: true });
          return new Promise(resolve => {
            fixture.release = () => resolve(Response.json({ data: [{ slug: 'il-moro', name: 'Older restaurant result', city: 'Los Angeles' }] }));
          });
        }
        if (term === 'Nonna Pia' && ++fixture.attempts === 1)
          return Promise.resolve(Response.json({}, { status: 503 }));
        return request(resource, options);
      };
    })()`,
  })
  await cdp.send('Page.navigate', { url: site.origin + '/partner#claim' })
  await search('Il Moro')
  await waitFor(() => cdp.evaluate('Boolean(window.claimSearchFixture.release)'), 10_000, { label: 'the first directory lookup is pending' })
  assert.equal(await suggestsAdding(), false, 'A pending search must not suggest creating a duplicate listing')

  await search('Nonna Pia')
  await waitFor(() => cdp.evaluate(`document.querySelector('${hub} [role=alert]')?.textContent.includes('Could not search')`), 10_000,
    { label: 'the failed lookup has a visible recovery action' })
  assert.equal(await suggestsAdding(), false, 'A failed search must not suggest creating a duplicate listing')
  assert.equal(await cdp.evaluate('window.claimSearchFixture.aborted'), true)

  await click(cdp, { selector: `${hub} button`, text: 'Try again' })
  const partnerRow = `${hub} [data-claim-listing="nonna-pia"]`
  const partner = `${partnerRow} a[href="/places/nonna-pia"]`
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${partner}')?.getClientRects().length)`), 15_000,
    { label: 'retry finds and links the real, already partnered listing' })
  assert.equal(await suggestsAdding(), false)
  assert.equal(await cdp.evaluate(`document.querySelector('${partnerRow}')?.textContent.includes('Claim now')`), false)

  await cdp.evaluate('window.claimSearchFixture.release()')
  await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  assert.equal(await cdp.evaluate(`document.querySelector('${hub}')?.textContent.includes('Older restaurant result')`), false)
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${partner}'))`), true)

  await search('NoFixtureListingZ94')
  await waitFor(suggestsAdding, 10_000, { label: 'a successful empty search offers to add a listing' })
  console.log('Partner search waits for a confirmed empty result, recovers after an outage, and links existing Tipami partners.')
}
finally {
  await close()
}
