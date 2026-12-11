import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

const site = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname), 'This test changes prices only in an isolated local demo')
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 320, height: 700, mobile: true }, startTimeoutMs: 60_000 })
const menu = 'section[aria-labelledby=manage-menu]'
const row = `${menu} .space-y-2 > div:first-child`
const nextRow = `${menu} .space-y-2 > div:nth-child(2)`
const activity = `document.querySelector('${row} [role=alert]')?.textContent`

try {
  await cdp.send('Page.navigate', { url: site.origin + '/account' })
  for (const [type, value] of [['email', 'nonna@tipami.test'], ['password', DEMO_PASSWORD]] as const) {
    await click(cdp, `main form input[type=${type}]`)
    await cdp.send('Input.insertText', { text: value })
  }
  await click(cdp, 'main form button[type=submit]')
  await waitFor(() => cdp.evaluate('Boolean(localStorage.getItem("tipami.auth"))'), 15_000)

  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const fixture = { reads: 0, writes: [], mode: 'pass', release: null };
      window.menuQuickFixture = fixture;
      window.fetch = async (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (pathname === '/api/manage/nonna-pia')
          fixture.reads++;
        const itemId = pathname.match(/^\\/api\\/manage\\/nonna-pia\\/items\\/(\\d+)$/)?.[1];
        if (itemId && options?.method === 'POST') {
          fixture.writes.push({ id: Number(itemId), body: JSON.parse(options.body) });
          if (fixture.mode === 'fail')
            return Response.json({ message: 'Temporary test failure' }, { status: 503 });
          if (fixture.mode === 'hold')
            await new Promise(resolve => { fixture.release = resolve });
        }
        return request(resource, options);
      };
    })()`,
  })

  await cdp.send('Page.navigate', { url: site.origin + '/manage?business=nonna-pia' })
  const input = async (selector: string, text: string) => {
    await click(cdp, selector)
    await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).select()`)
    await cdp.send('Input.insertText', { text })
  }
  const field = `${row} input`
  const save = () => click(cdp, { selector: `${row} button`, text: 'Save' })
  await waitFor(() => cdp.evaluate(`document.querySelector('${field}')?.value`), 15_000)
  const originalPrice = await cdp.evaluate<number>(`Math.round(Number(document.querySelector('${field}').value) * 100)`)
  await input(field, '18.279')
  await save()
  assert.deepEqual(await cdp.evaluate('window.menuQuickFixture.writes'), [], 'Over-precision never reaches the update endpoint')
  await waitFor(() => cdp.evaluate(activity), 5_000, { label: 'the price validation error is shown in the row' })

  await input(`${nextRow} input`, '21.13')
  await input(field, '18,27')
  await cdp.evaluate("window.menuQuickFixture.mode = 'fail'")
  await save()
  await waitFor(() => cdp.evaluate(`${activity}?.includes('Temporary test failure')`), 5_000)
  assert.equal(await cdp.evaluate(`document.querySelector('${field}').value`), '18,27', 'A failed save keeps the entered price')

  await cdp.evaluate("window.menuQuickFixture.mode = 'hold'")
  await save()
  await waitFor(() => cdp.evaluate('Boolean(window.menuQuickFixture.release)'), 5_000)
  assert.equal(await cdp.evaluate(`document.querySelector('${field}').disabled`), true, 'A pending item is protected from overlapping writes')
  assert.equal(await cdp.evaluate(`document.querySelector('${nextRow} input').disabled`), false, 'Another item remains editable')
  assert.equal(await cdp.evaluate('window.menuQuickFixture.writes.length'), 2)
  await cdp.evaluate("window.menuQuickFixture.mode = 'pass'; window.menuQuickFixture.release()")
  await waitFor(() => cdp.evaluate(`document.querySelector('${row} [role=status]')?.textContent.includes('Saved')`), 10_000)
  const id = await cdp.evaluate<number>('window.menuQuickFixture.writes[1].id')
  assert.deepEqual(await cdp.evaluate('window.menuQuickFixture.writes.map(write => write.body)'), [{ priceCents: 1827, expectedPriceCents: originalPrice }, { priceCents: 1827, expectedPriceCents: originalPrice }])
  assert.equal(await cdp.evaluate(`document.querySelector('${field}').value`), '18.27')
  assert.equal(await cdp.evaluate(`document.querySelector('${nextRow} input').value`), '21.13', 'Other price drafts survive the save')
  assert.equal(await cdp.evaluate('window.menuQuickFixture.reads'), 1, 'Saving does not reload the merchant console')

  async function buyerMenuItem() {
    const response = await fetch(site.origin + '/api/businesses/nonna-pia/menu', { cache: 'no-store' })
    assert.equal(response.status, 200)
    const { data } = await response.json() as { data: { sections: Array<{ items: Array<{ id: number, priceCents: number }> }> } }
    return data.sections.flatMap(section => section.items).find(item => item.id === id)
  }
  assert.equal((await buyerMenuItem())?.priceCents, 1827, 'The buyer menu serves the exact persisted price')
  await input(field, '19.30')
  const competingSave = await cdp.evaluate<number>(`(async () => {
    const csrf = document.cookie.match(/(?:^|;\\s*)X-CSRF-Token=([^;]+)/)?.[1] || '';
    const response = await fetch('/api/manage/nonna-pia/items/${id}', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': decodeURIComponent(csrf),
        authorization: 'Bearer ' + localStorage.getItem('tipami.auth'),
      },
      body: JSON.stringify({ priceCents: 1865 }),
    });
    return response.status;
  })()`)
  assert.equal(competingSave, 200, 'A separate write changes the saved price while the merchant has a draft')
  await click(cdp, { selector: `${row} button`, text: 'On' })
  await waitFor(async () => (await buyerMenuItem()) === undefined, 10_000, { label: 'a sold-out item is removed from the buyer menu' })
  await click(cdp, { selector: `${row} button`, text: 'Off' })
  await waitFor(async () => (await buyerMenuItem())?.priceCents === 1865, 10_000, { label: 'availability edits leave the newer price in place' })
  await save()
  await waitFor(() => cdp.evaluate(`${activity}?.includes('18.65')`), 6_000, { label: 'the stale save explains the current saved price' })
  assert.equal((await buyerMenuItem())?.priceCents, 1865, 'The buyer menu keeps the newer price after the conflict')
  assert.equal(await cdp.evaluate(`document.querySelector('${field}').value`), '19.30', 'The conflict preserves the merchant’s draft')
  assert.equal(await cdp.evaluate(`document.querySelector('${nextRow} input').value`), '21.13')
  await save()
  await waitFor(async () => (await buyerMenuItem())?.priceCents === 1930, 10_000, { label: 'a deliberate second save applies the reviewed price' })
  assert.equal(await cdp.evaluate('window.menuQuickFixture.reads'), 1)
  console.log('Merchant Quick Edit preserves price drafts on failure and conflict, and availability changes reach the buyer menu.')
}
finally {
  await close()
}
