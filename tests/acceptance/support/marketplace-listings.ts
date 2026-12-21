import type { Cdp } from '@stacksjs/testing/browser'
import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_OPERATOR_EMAIL } from '../../../app/Actions/Account/surfaces'
import { dashboardOrigin } from '../../../config/dashboard'
import { signInOnWeb } from './sign-in'

const listings = 'section[aria-labelledby=listing-management]'

export async function verifyMarketplaceListings(cdp: Cdp, origin: string) {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const fetchOriginal = window.fetch.bind(window);
      const calls = window.listingFixture = { reads: [], details: 0, saves: [], superseded: 0, aborted: 0 };
      window.fetch = (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (url.pathname === '/api/admin/listings') {
          const [q, kitchen, after] = ['q', 'kitchen', 'after'].map(name => url.searchParams.get(name));
          calls.reads.push({ q, kitchen, after });
          if (q === 'Slow')
            return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
              calls.superseded += 1;
              reject(options.signal.reason);
            }, { once: true }));
          const matched = q === 'Nook' && kitchen === 'missing';
          const name = matched ? (after ? 'Second Fixture Kitchen' : 'First Fixture Kitchen') : 'Initial Fixture Kitchen';
          const data = [{ name, slug: 'fixture-kitchen', city: 'Fixture City', type: 'restaurant', mergeEligible: true, kitchenAccess: matched ? 'missing' : null }];
          if (!matched) {
            data.push({ ...data[0], slug: 'other-kitchen', city: 'Other City', hidden: true, mergeEligible: false });
            data.push({ ...data[0], slug: 'home-kitchen', name: 'Ada', type: 'home_kitchen', isPartner: true, mergeEligible: false });
          }
          return Promise.resolve(Response.json({ data, nextCursor: matched && !after ? 'page-2' : null }));
        }
        if (url.pathname !== '/api/admin/listings/fixture-kitchen/details')
          return fetchOriginal(resource, options);
        if (options?.method === 'POST') {
          calls.saves.push(JSON.parse(options.body));
          return Promise.resolve(calls.saves.length === 1
            ? Response.json({ message: 'Someone changed these details.' }, { status: 409 })
            : Response.json({ data: { ok: true } }));
        }
        calls.details += 1;
        if (calls.details === 1) {
          return new Promise((_, reject) => options?.signal?.addEventListener('abort', () => {
            calls.aborted += 1;
            reject(options.signal.reason);
          }, { once: true }));
        }
        if (calls.details === 2 || calls.details === 4)
          return Promise.resolve(Response.json({ message: 'Listing details are unavailable' }, { status: 503 }));
        if (calls.details >= 5) {
          const data = { slug: 'fixture-kitchen', source: 'test', revision: 'latest-revision',
            details: { name: 'Saved Fixture Kitchen', description: 'Saved hours description', cuisine: '', phone: '+1 213 555 0103', website: '' } };
          return Promise.resolve(Response.json({ data }));
        }
        const data = { slug: 'fixture-kitchen', source: 'test', revision: 'fixture-revision',
          details: { name: 'Second Fixture Kitchen', description: '', cuisine: '', phone: '', website: '' } };
        return Promise.resolve(Response.json({ data }));
      };
    })()`,
  })
  await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=listings&locale=en` })
  const entry = await waitFor(() => cdp.evaluate<string>(`(() => {
    if (location.pathname === '/onboarding' && document.querySelector('[data-dashboard-onboarding]'))
      return 'onboarding';
    const preference = JSON.parse(localStorage.getItem('stacks-dashboard-onboarding') ?? 'null');
    return (preference?.completedAt || preference?.skippedAt) && document.querySelector('${listings} input[type=search]') ? 'listings' : '';
  })()`), 20_000, { label: 'Dashboard onboarding or Listings' })
  if (entry === 'onboarding')
    await click(cdp, { selector: '[data-dashboard-onboarding] button', text: 'Skip' })
  const row = (name: string) => cdp.evaluate(`document.querySelector('${listings}')?.textContent.includes(${JSON.stringify(name)})`)
  await waitFor(() => row('Initial Fixture Kitchen'), 20_000)
  const actionNames = async () => {
    type AccessibleNode = { role: { value: string }, name?: { value: string } }
    const { nodes } = await cdp.send<{ nodes: AccessibleNode[] }>('Accessibility.getFullAXTree')
    return nodes.filter(node => node.role.value === 'button').map(node => node.name?.value)
  }
  const initialActions = await actionNames()
  for (const action of ['Edit listing', 'Merge duplicate', 'Take it down'])
    assert.ok(initialActions.includes(action + ' · Initial Fixture Kitchen · Fixture City'), action + ' identifies the listing and city')
  assert.ok(initialActions.includes('Put it back · Initial Fixture Kitchen · Other City'), 'Restore identifies the other location')
  assert.ok(await row('Fixture City · Home kitchen'), 'Use the localized business type instead of the database value')
  const search = `${listings} input[type=search]`
  const submit = `${listings} button[type=submit]`
  await click(cdp, search)
  await cdp.send('Input.insertText', { text: 'Slow' })
  await click(cdp, submit)
  await waitFor(() => cdp.evaluate('window.listingFixture.reads.some(read => read.q === "Slow")'), 10_000)
  await waitFor(() => cdp.evaluate(`document.querySelector('${submit}')?.disabled`), 10_000, { label: 'The submitted search cannot be sent twice while pending' })
  assert.equal(await cdp.evaluate(`document.querySelector('${listings} form + [role=status]')?.textContent.trim()`), 'Loading', 'Listings announces a pending search below its filters')

  await click(cdp, search)
  await cdp.evaluate(`document.querySelector('${search}').select()`)
  await cdp.send('Input.insertText', { text: 'Nook' })
  await click(cdp, `${listings} input[type=checkbox]`)
  await waitFor(() => cdp.evaluate(`document.querySelector('${submit}')?.disabled === false`), 5_000, { label: 'Edited filters can replace a pending search' })
  await click(cdp, submit)
  await waitFor(() => cdp.evaluate('window.listingFixture.superseded === 1'), 10_000, { label: 'The superseded Listings request is canceled' })
  await waitFor(() => row('First Fixture Kitchen'), 15_000, { label: 'the first filtered kitchen appears' })
  assert.ok((await actionNames()).includes('Edit listing · First Fixture Kitchen · Fixture City'), 'Search identifies the new listing')
  await click(cdp, { selector: `${listings} nav button`, text: 'Next page' })
  await waitFor(() => row('Second Fixture Kitchen'), 15_000, { label: 'the second filtered kitchen appears' })
  const nextActions = await actionNames()
  const editAction = 'Edit listing · Second Fixture Kitchen · Fixture City'
  assert.ok(nextActions.includes(editAction), 'Paging updates the accessible name')
  assert.ok(!nextActions.includes('Edit listing · First Fixture Kitchen · Fixture City'), 'Paging removes the previous name')
  assert.deepEqual(await cdp.evaluate('window.listingFixture.reads'), [
    { q: '', kitchen: null, after: null },
    { q: 'Slow', kitchen: null, after: null },
    { q: 'Nook', kitchen: 'missing', after: null },
    { q: 'Nook', kitchen: 'missing', after: 'page-2' },
  ], 'Pagination preserves the submitted search and kitchen filter')
  assert.ok(await cdp.evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'), 'Listings fit a 320px viewport')

  const openEditor = () => click(cdp, { selector: `${listings} button`, text: editAction })
  await openEditor()
  await waitFor(() => cdp.evaluate('window.listingFixture.details === 1 && Boolean(document.querySelector("dialog[open]"))'), 10_000)
  assert.ok(await cdp.evaluate(`Array.from(document.querySelectorAll('dialog[open] button')).some(button =>
    button.textContent.trim() === 'Cancel' && !button.disabled)`), 'A pending listing read keeps Cancel available')
  await click(cdp, { selector: 'dialog[open] button', text: 'Cancel' })
  await waitFor(() => cdp.evaluate('window.listingFixture.aborted === 1 && !document.querySelector("dialog[open]")'), 10_000)

  await openEditor()
  await waitFor(() => cdp.evaluate(`document.querySelector('dialog[open] [role=alert]')?.textContent.includes('Listing details are unavailable')`), 10_000)
  await click(cdp, { selector: 'dialog[open] button', text: 'Try again' })
  await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('dialog[open] input')).some(input => input.value === 'Second Fixture Kitchen')`), 10_000)
  assert.equal(await cdp.evaluate('window.listingFixture.details'), 3, 'Retry reloads the same listing once')
  assert.ok(await cdp.evaluate(`Array.from(document.querySelectorAll('dialog[open] button')).some(button =>
    button.textContent.trim() === 'Save' && !button.disabled)`), 'The recovered listing is editable')

  const editField = async (field: string, value: string) => {
    await click(cdp, `dialog[open] ${field}`)
    await cdp.evaluate(`document.querySelector('dialog[open] ${field}').select()`)
    await cdp.send('Input.insertText', { text: value })
  }
  const name = 'input[maxlength="160"]'
  const cuisine = 'input[maxlength="200"]'
  const save = () => click(cdp, { selector: 'dialog[open] button', text: 'Save' })
  const review = () => click(cdp, { selector: 'dialog[open] button', text: 'Review latest changes' })
  const fieldValue = (field: string) => cdp.evaluate<string>(`document.querySelector('dialog[open] ${field}')?.value`)
  await editField(name, 'Draft Fixture Kitchen')
  await editField('textarea', 'Draft seasonal description')
  await editField(cuisine, 'Seasonal')
  await save()
  await waitFor(() => cdp.evaluate('window.listingFixture.saves.length === 1'), 10_000)
  await review()
  await waitFor(() => cdp.evaluate(`document.querySelector('dialog[open] [role=alert]')?.textContent.includes('Listing details are unavailable')`), 10_000)
  assert.equal(await fieldValue(name), 'Draft Fixture Kitchen', 'A failed refresh preserves the draft')
  await review()
  const conflict = 'dialog[open] [data-listing-conflict=name]'
  await waitFor(() => cdp.evaluate(`document.querySelector('${conflict}')?.textContent.includes('Saved Fixture Kitchen')`), 10_000)
  assert.ok(await cdp.evaluate(`document.querySelector('${conflict}')?.textContent.includes('Draft Fixture Kitchen')`))
  assert.equal(await fieldValue(cuisine), 'Seasonal', 'The operator keeps an unrelated edit')
  assert.equal(await fieldValue('input[type=tel]'), '+1 213 555 0103', 'The latest unrelated saved change is retained')
  assert.ok(await cdp.evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'), 'Conflict review fits the narrow dashboard')
  assert.ok(await cdp.evaluate(`document.querySelector('dialog[open] button[type=submit]')?.disabled`), 'Saving waits for an explicit conflict choice')
  await click(cdp, { selector: `${conflict} button`, text: 'Use saved value' })
  assert.equal(await fieldValue(name), 'Saved Fixture Kitchen')
  assert.ok(await cdp.evaluate(`document.querySelector('dialog[open] button[type=submit]')?.disabled`), 'Another field still needs review')
  await click(cdp, { selector: 'dialog[open] [data-listing-conflict=description] button', text: 'Keep my edit' })
  assert.equal(await fieldValue('textarea'), 'Draft seasonal description')
  await save()
  await waitFor(() => cdp.evaluate('window.listingFixture.saves.length === 2 && !document.querySelector("dialog[open]")'), 10_000)
  assert.deepEqual(await cdp.evaluate('window.listingFixture.saves'), [
    { revision: 'fixture-revision', details: { name: 'Draft Fixture Kitchen', description: 'Draft seasonal description', cuisine: 'Seasonal', phone: '', website: '' } },
    { revision: 'latest-revision', details: { name: 'Saved Fixture Kitchen', description: 'Draft seasonal description', cuisine: 'Seasonal', phone: '+1 213 555 0103', website: '' } },
  ])
  for (const [locale, kitchen, edit] of [['de', 'Hausküche', 'Eintrag bearbeiten'], ['nl', 'Thuiskeuken', 'Vermelding bewerken']]) {
    await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=listings&locale=${locale}` })
    await waitFor(() => row('Fixture City · ' + kitchen), 15_000, { label: locale + ' business type' })
    assert.ok((await actionNames()).includes(edit + ' · Initial Fixture Kitchen · Fixture City'), locale + ' action identifies the location')
    assert.ok(await cdp.evaluate('document.documentElement.scrollWidth === document.documentElement.clientWidth'), locale + ' listings fit at 320px')
  }
  console.log('Marketplace Listings recovers search, editor reads, and concurrent edits at 320px.')
}

if (import.meta.main) {
  const origin = new URL(Bun.argv[2] ?? dashboardOrigin).origin
  const { cdp, close } = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 700, mobile: true } })

  try {
    const loginRequests = new Set<string>()
    let loginStatus: number | undefined
    await cdp.send('Network.enable')
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (request.method === 'POST' && new URL(request.url).pathname === '/login')
        loginRequests.add(requestId)
    })
    cdp.on('Network.responseReceived', ({ requestId, response }) => {
      if (loginRequests.has(requestId))
        loginStatus = response.status
    })
    await cdp.send('Page.navigate', { url: `${origin}/login` })
    await waitFor(() => cdp.evaluate('Boolean(document.querySelector("form input[type=email]"))'), 15_000, { label: 'Marketplace Listings sign-in form' })
    await signInOnWeb(cdp, DEMO_OPERATOR_EMAIL, { form: 'form', signedIn: async () => true })
    await waitFor(() => {
      assert(!loginStatus || loginStatus < 400, `Marketplace Listings sign-in returned HTTP ${loginStatus}`)
      return cdp.evaluate('location.pathname !== "/login"')
    }, 15_000, { label: 'Marketplace Listings operator signs in' })
    await verifyMarketplaceListings(cdp, origin)
  }
  finally {
    await close()
  }
}
