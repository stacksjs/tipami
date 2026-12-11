import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

const site = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname), 'This test creates a list in an isolated local demo')
const owner = await launch({ shared: false, headless: true, viewport: { width: 320, height: 700, mobile: true }, startTimeoutMs: 60_000 })
const { cdp } = owner
const title = `Private-list acceptance ${crypto.randomUUID().slice(0, 8)}`
const note = `Personal food note ${crypto.randomUUID().slice(0, 8)}`

async function signIn(browser: typeof owner, email: string) {
  const tab = browser.cdp
  await tab.send('Page.navigate', { url: site.origin + '/account' })
  for (const [type, value] of [['email', email], ['password', DEMO_PASSWORD]] as const) {
    await click(tab, `main form input[type=${type}]`)
    await tab.send('Input.insertText', { text: value })
  }
  await tab.evaluate(`document.querySelector('main form').addEventListener('submit', () => {
    document.cookie = 'X-CSRF-Token=; Path=/; Max-Age=0';
    performance.clearResourceTimings();
  }, { capture: true, once: true })`)
  await click(tab, 'main form button[type=submit]')
  await waitFor(() => tab.evaluate('Boolean(localStorage.getItem("tipami.auth"))'), 15_000, { label: 'signed-in account' })
  const writes = await tab.evaluate<{ path: string, status: number }[]>(`performance.getEntriesByType('resource')
    .map(entry => ({ path: new URL(entry.name).pathname, status: entry.responseStatus }))
    .filter(entry => ['/api/csrf', '/login'].includes(entry.path))`)
  assert.deepEqual(writes, [{ path: '/api/csrf', status: 204 }, { path: '/login', status: 200 }],
    'Submitting an account form with no cookie uses the server bootstrap before login')
}

try {
  await signIn(owner, 'customer@tipami.test')
  await cdp.send('Page.navigate', { url: site.origin + '/saved' })
  await click(cdp, { selector: 'section[aria-labelledby=saved-lists-heading] button', text: 'New list' })
  const form = 'section[aria-labelledby=saved-lists-heading] form'
  assert.equal(await cdp.evaluate(`document.querySelector('${form} input[type=checkbox]')?.checked`), false)
  await click(cdp, `${form} input[required]`)
  await cdp.send('Input.insertText', { text: title })
  await click(cdp, `${form} button[type=submit]`)
  const path = await waitFor(() => cdp.evaluate<string>(`Array.from(document.querySelectorAll('main article'))
    .find(el => el.textContent.includes(${JSON.stringify(title)}))?.querySelector('a').getAttribute('href')`), 15_000, { label: 'the new list has its normal Saved link' })
  await click(cdp, `main article a[href="${path}"]`)
  await waitFor(() => cdp.evaluate(`document.querySelector('main h1')?.textContent.includes(${JSON.stringify(title)})`), 15_000)
  const added = await cdp.evaluate<number>(`(async () => {
    const token = document.cookie.match(/(?:^|;\\s*)X-CSRF-Token=([^;]+)/)?.[1] || '';
    return (await fetch('/api' + location.pathname + '/items', { method: 'POST', headers: {
      'content-type': 'application/json', 'x-csrf-token': decodeURIComponent(token), authorization: 'Bearer ' + localStorage.getItem('tipami.auth'),
    }, body: JSON.stringify({ businessSlug: 'nonna-pia', note: ${JSON.stringify(note)} }) })).status;
  })()`)
  assert.ok(added >= 200 && added < 300, 'The owner adds a stop through the real list API')
  const ownerApi = () => cdp.evaluate<{ status: number, cache: string, data?: { title: string, isPublic: boolean } }>(`(async () => {
    const res = await fetch('/api' + ${JSON.stringify(path)}, { headers: {
      authorization: 'Bearer ' + localStorage.getItem('tipami.auth'),
    }, cache: 'no-store' });
    return { status: res.status, cache: res.headers.get('cache-control'), data: (await res.json()).data };
  })()`)
  assert.equal((await ownerApi()).data?.isPublic, false, 'Saved creates a private list by default')
  await click(cdp, { selector: 'main button', text: 'Edit list' })
  await click(cdp, 'main form input[type=checkbox]')
  await click(cdp, 'main form button[type=submit]')
  await waitFor(async () => (await ownerApi()).data?.isPublic === true, 10_000, { label: 'the owner explicitly publishes the new list' })
  assert.equal((await fetch(site.origin + path, { cache: 'no-store' })).status, 200)
  await click(cdp, { selector: 'main button', text: 'Edit list' })
  await click(cdp, 'main form input[type=checkbox]')
  await click(cdp, 'main form button[type=submit]')
  await waitFor(async () => (await ownerApi()).data?.isPublic === false, 10_000, { label: 'the edit actually converts the list to private' })
  const anon = await fetch(site.origin + path, { cache: 'no-store' })
  assert.equal(anon.status, 404)
  assert.match(anon.headers.get('cache-control') ?? '', /private.*no-store/)
  assert.doesNotMatch(await anon.text(), new RegExp(title + '|' + note))
  const anonApi = await fetch(site.origin + '/api' + path, { cache: 'no-store' })
  assert.equal(anonApi.status, 404)
  assert.match(anonApi.headers.get('cache-control') ?? '', /private.*no-store/)
  const doc = await cdp.evaluate<{ status: number, cache: string, leaks: boolean }>(`(async () => {
    const res = await fetch(${JSON.stringify(path)}, { cache: 'no-store' });
    const html = await res.text();
    return { status: res.status, cache: res.headers.get('cache-control'), leaks: html.includes(${JSON.stringify(title)}) || html.includes(${JSON.stringify(note)}) };
  })()`)
  assert.equal(doc.status, 200, 'The owner can request the private list URL directly')
  assert.match(doc.cache, /private.*no-store/)
  assert.equal(doc.leaks, false, 'The private list is absent from the server document')
  assert.match((await ownerApi()).cache, /private.*no-store/)

  await cdp.send('Page.navigate', { url: site.origin + '/saved' })
  await click(cdp, `main article a[href="${path}"]`)
  const listVisible = () => cdp.evaluate(`document.querySelector('main h1')?.textContent.includes(${JSON.stringify(title)})
    && document.querySelector('main ol')?.textContent.includes(${JSON.stringify(note)})`)
  await waitFor(listVisible, 15_000, { label: 'Saved opens the actual private list with its stop note' })
  assert.equal(await cdp.evaluate(`Array.from(document.querySelectorAll('main button')).some(button => button.textContent.includes('Copy list link'))`), false)

  const stranger = await launch({ shared: false, headless: true, startTimeoutMs: 60_000 })
  try {
    await signIn(stranger, 'nonna@tipami.test')
    const denied = await stranger.cdp.evaluate<number[]>(`(async () => {
      const path = ${JSON.stringify(path)};
      const res = await fetch('/api' + path, { headers: { authorization: 'Bearer ' + localStorage.getItem('tipami.auth') }, cache: 'no-store' });
      return [(await fetch(path, { cache: 'no-store' })).status, res.status];
    })()`)
    assert.deepEqual(denied, [404, 404], 'Another signed-in account receives 404 on both paths')
  }
  finally {
    await stranger.close()
  }

  await click(cdp, { selector: 'main button', text: 'Edit list' })
  const updatedTitle = title + ' updated'
  const titleInput = 'main form input[required]'
  await click(cdp, titleInput)
  await cdp.evaluate(`document.querySelector(${JSON.stringify(titleInput)}).select()`)
  await cdp.send('Input.insertText', { text: updatedTitle })
  await click(cdp, 'main form input[type=checkbox]')
  await click(cdp, 'main form button[type=submit]')
  await waitFor(async () => {
    const { data } = await ownerApi()
    return data?.isPublic === true && data.title === updatedTitle
  }, 10_000, { label: 'the owner can edit and publish the recovered list again' })
  await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('main button')).some(button => button.textContent.includes('Copy list link'))`), 5_000, { label: 'sharing comes back when the list becomes public' })
  const published = await fetch(site.origin + path, { cache: 'no-store' })
  assert.equal(published.status, 200)
  assert.ok((await published.text()).includes(updatedTitle))
  const quickTitle = title + ' from a restaurant'
  await cdp.send('Page.navigate', { url: site.origin + '/places/nonna-pia' })
  const quickPanel = 'main .inline-block:has(> button[aria-expanded="true"])'
  await click(cdp, { selector: 'main button[aria-expanded]', text: 'Add to list' })
  await click(cdp, { selector: `${quickPanel} button`, text: 'New list' })
  assert.equal(await cdp.evaluate(`document.querySelector('${quickPanel} input[type=checkbox]')?.checked`), false)
  await click(cdp, `${quickPanel} input[maxlength="100"]`)
  await cdp.send('Input.insertText', { text: quickTitle })
  await click(cdp, { selector: `${quickPanel} button`, text: 'Create list' })
  await waitFor(() => cdp.evaluate(`document.querySelector('${quickPanel} [role=status]')?.textContent.includes('Added to list')`), 10_000, { label: 'the restaurant was added to the new list' })
  const quickList = await cdp.evaluate<{ slug: string, isPublic: boolean, itemCount: number }>(`(async () => {
    const res = await fetch('/api/lists/mine', { headers: {
      authorization: 'Bearer ' + localStorage.getItem('tipami.auth'),
    }, cache: 'no-store' });
    return (await res.json()).data.find(item => item.title === ${JSON.stringify(quickTitle)});
  })()`)
  assert.equal(quickList.isPublic, false)
  assert.equal(quickList.itemCount, 1)
  assert.equal((await fetch(site.origin + '/lists/' + quickList.slug, { cache: 'no-store' })).status, 404)
  console.log('Saved creates a private list, and its owner can publish it, make it private again, and republish it. Guests and other accounts cannot read the private list.')
}
finally {
  await owner.close()
}
