import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { elapse, holdsFor } from './support/wait'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const activity = await fetch(`${origin}/api/activity?limit=40`, { signal: AbortSignal.timeout(15_000) })
assert.equal(activity.status, 200)
const { data } = await activity.json() as { data: { items: Array<{ list?: { slug: string, title: string }, person?: { handle: string } }> } }
const entry = data.items.find(item => item.list?.slug && item.person?.handle)
assert(entry?.list && entry.person, 'The demo activity includes a public list and its curator')
const listPath = `/lists/${encodeURIComponent(entry.list.slug)}`
const profilePath = `/people/${encodeURIComponent(entry.person.handle)}`
const { cdp, close } = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 700, mobile: true } })

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const fixture = { mode: 'unavailable', writes: [] };
      window.shareFixture = fixture;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, get() {
        if (fixture.mode === 'unavailable')
          return undefined;
        return { async writeText(href) {
          if (fixture.mode === 'denied')
            throw new DOMException('Denied by browser', 'NotAllowedError');
          fixture.writes.push(href);
        } };
      } });
      if (location.pathname !== '/saved')
        return;
      localStorage.setItem('tipami.auth', 'share-list-fixture');
      const request = window.fetch.bind(window);
      window.fetch = (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (pathname === '/api/lists/mine')
          return Promise.resolve(Response.json({ data: [
            ${JSON.stringify({ ...entry.list, city: '', itemCount: 2, isPublic: true })},
            { slug: 'unshared-fixture', title: 'Private fixture', city: '', itemCount: 0, isPublic: false },
          ] }));
        if (pathname === '/api/saved')
          return Promise.resolve(Response.json({ data: [] }));
        if (pathname === '/api/me')
          return Promise.resolve(Response.json({ data: { user: { id: 1 } } }));
        return request(resource, options);
      };
    })()`,
  })

  const buttonText = (label: string) => cdp.evaluate(`Array.from(document.querySelectorAll('main button')).some(button => button.textContent.trim() === ${JSON.stringify(label)})`)
  for (const [page, canonical, before, after, warning] of [
    [listPath + '?source=share-test', listPath, 'Copy list link', 'List link copied', 'Could not copy the link.'],
    ['/de' + profilePath + '?source=share-test', '/de' + profilePath, 'Link kopieren', 'Link kopiert', 'Der Link konnte nicht kopiert werden.'],
    ['/saved', listPath, 'Copy list link', 'List link copied', 'Could not copy the link.'],
  ] as const) {
    const copy = () => click(cdp, { selector: 'main button', text: before })
    await cdp.send('Page.navigate', { url: origin + page })
    await copy()
    if (page === '/saved') {
      assert.equal(await cdp.evaluate(`Array.from(document.querySelectorAll('main article')).find(card => card.textContent.includes('Private fixture'))?.querySelector('button') === null`), true, 'A private list does not display a public share control')
    }
    assert.equal(await buttonText(after), false, 'A missing Clipboard API cannot confirm a copy')
    await waitFor(() => cdp.evaluate(`document.querySelector('.tipami-toast-stack')?.textContent.includes(${JSON.stringify(warning)})`), 5_000, { label: 'the storefront reports an unavailable clipboard in the current language' })
    await cdp.evaluate("window.shareFixture.mode = 'denied'")
    await copy()
    assert.equal(await buttonText(after), false, 'A denied Clipboard API cannot confirm a copy')
    await cdp.evaluate("window.shareFixture.mode = 'success'")
    await copy()
    await waitFor(() => buttonText(after), 5_000, { label: 'the storefront confirms a successful copy' })
    assert.deepEqual(await cdp.evaluate('window.shareFixture.writes'), [origin + canonical], 'The copy uses a public URL without page-specific query parameters')
    await elapse(1200, 'partway through the first confirmation, so its deadline falls after the second copy')
    await click(cdp, { selector: 'main button', text: after })
    await waitFor(() => cdp.evaluate('window.shareFixture.writes.length === 2'), 5_000, { label: 'the same link can be copied again' })
    await holdsFor(() => buttonText(after), 1200, 'The earlier feedback deadline does not clear the second confirmation')
    await waitFor(() => buttonText(before), 5_000, { label: 'the share control returns to its ready state' })
  }
  console.log('Saved lists, public lists, and profiles confirm only successful copies of their public URLs.')
}
finally {
  await close()
}
