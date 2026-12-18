import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

const site = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname), 'Sign in with a seeded operator on a local demo')
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 })
const listings = 'section[aria-labelledby=operations-listings]'
const input = `${listings} input[type=search]`
const listingLink = `${listings} a[href^="/places/"]`
const visible = (selector: string) => cdp.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`)
const sectionText = (message: string) => cdp.evaluate<boolean>(`Boolean(document.querySelector('${listings}')?.textContent.includes(${JSON.stringify(message)}))`)

async function search(term: string) {
  await click(cdp, input)
  await cdp.evaluate(`document.querySelector('${input}').select()`)
  await cdp.send('Input.insertText', { text: term })
}

try {
  await cdp.send('Page.navigate', { url: site.origin + '/account' })
  for (const [type, value] of [['email', DEMO_OPERATOR_EMAIL], ['password', DEMO_PASSWORD]] as const) {
    await click(cdp, `main form input[type=${type}]`)
    await cdp.send('Input.insertText', { text: value })
  }
  await click(cdp, 'main form button[type=submit]')
  await waitFor(() => cdp.evaluate('Boolean(localStorage.getItem("tipami.auth"))'), 15_000, { label: 'the demo operator is signed in' })

  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const fixture = window.operationsListings = { checks: 0, attempts: 0, aborted: false, release: null };
      window.fetch = (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (url.pathname === '/api/admin/guards') {
          fixture.checks++;
          if (fixture.checks === 1)
            return Promise.reject(new TypeError('Connection lost'));
          if (fixture.checks === 2)
            return Promise.resolve(Response.json({ data: { allPassed: true, results: [] } }));
        }
        if (url.pathname !== '/api/admin/listings')
          return request(resource, options);
        const term = url.searchParams.get('q');
        if (term === 'Il Moro') {
          options.signal.addEventListener('abort', () => { fixture.aborted = true }, { once: true });
          return new Promise(resolve => {
            fixture.release = () => resolve(Response.json({ data: [{ slug: 'stale-fixture', name: 'Older restaurant result', city: 'Los Angeles' }] }));
          });
        }
        if (term === 'Denied listing')
          return Promise.resolve(Response.json({}, { status: 403 }));
        if (term === 'Nonna Pia' && ++fixture.attempts === 1)
          return Promise.resolve(Response.json({}, { status: 503 }));
        return request(resource, options);
      };
    })()`,
  })
  await cdp.send('Page.navigate', { url: site.origin + '/admin' })
  await waitFor(() => visible(listingLink), 15_000, { label: 'the operator can see real listings' })
  const retryChecks = '[data-testid="retry-operations-checks"]'
  for (const attempt of [1, 2]) {
    await waitFor(() => visible(retryChecks), 5000, { label: 'Unavailable or empty checks offer a retry' })
    assert.equal(await cdp.evaluate('window.operationsListings.checks'), attempt)
    assert.equal(await cdp.evaluate('document.querySelector("main").innerText.includes("All checks passed")'), false)
    await click(cdp, retryChecks)
  }
  await waitFor(() => cdp.evaluate('document.querySelector("main").innerText.includes("All checks passed")'), 10_000, { label: 'Real demo checks recover' })
  assert.equal(await visible(retryChecks), false)
  assert.equal(await visible(listingLink), true)
  await search('Il Moro')
  await waitFor(() => cdp.evaluate('Boolean(window.operationsListings.release)'), 10_000, { label: 'the previous search is still pending' })
  assert.equal(await visible(listingLink), false, 'Previously loaded listings cannot be moderated while a newer search is pending')

  await search('Nonna Pia')
  await waitFor(() => sectionText('Could not load listings.'), 10_000, { label: 'a temporary failure offers a listings retry' })
  assert.equal(await sectionText('No listings match your search.'), false)
  assert.equal(await cdp.evaluate('window.operationsListings.aborted'), true)
  await click(cdp, { selector: `${listings} button`, text: 'Try again' })
  const partner = `${listings} a[href="/places/nonna-pia"]`
  await waitFor(() => visible(partner), 15_000, { label: 'retry shows the real matching listing' })
  await cdp.evaluate('window.operationsListings.release()')
  await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  assert.equal(await sectionText('Older restaurant result'), false)
  assert.equal(await visible(partner), true)

  await search('NoFixtureListingZ94')
  await waitFor(() => sectionText('No listings match your search.'), 10_000, { label: 'a confirmed empty response is shown' })
  assert.equal(await visible(listingLink), false)
  assert.equal(await cdp.evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'), true)
  await search('Denied listing')
  await waitFor(() => sectionText('This account cannot manage listings.'), 10_000, { label: 'denied listings show the permission problem' })
  assert.equal(await visible(input), false)
  assert.equal(await visible(listingLink), false)
  assert.equal(await sectionText('Try again'), false)
  console.log('Operations Listings hides stale rows, retries temporary failures, and distinguishes empty results from denied access at 320px.')
}
finally {
  await close()
}
