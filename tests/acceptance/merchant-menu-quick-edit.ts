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
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${field}')?.value)`), 10_000)
  const initialPriceCents = Math.round(Number(await cdp.evaluate<string>(`document.querySelector('${field}').value`)) * 100)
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
  assert.deepEqual(await cdp.evaluate('window.menuQuickFixture.writes.map(write => write.body)'), [
    { priceCents: 1827, expectedPriceCents: initialPriceCents },
    { priceCents: 1827, expectedPriceCents: initialPriceCents },
  ])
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

  // Simulate another manager saving a newer price while this tab has an open draft.
  await input(field, '19.45')
  const { auth, csrf } = await cdp.evaluate<{ auth: string, csrf: string }>(`(() => ({
    auth: localStorage.getItem('tipami.auth') || '',
    csrf: document.cookie.match(/(?:^|;\\s*)X-CSRF-Token=([^;]+)/)?.[1] || '',
  }))()`)
  const externalSave = await fetch(`${site.origin}/api/manage/nonna-pia/items/${id}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'authorization': `Bearer ${auth}`,
      'cookie': `X-CSRF-Token=${csrf}`,
      'x-csrf-token': csrf,
    },
    body: JSON.stringify({ priceCents: 2250, expectedPriceCents: 1827 }),
  })
  assert.equal(externalSave.status, 200, 'Another manager updates the item price concurrently')
  assert.equal((await buyerMenuItem())?.priceCents, 2250, 'The buyer menu reflects the newer concurrent price')

  await save()
  await waitFor(() => cdp.evaluate(`${activity}?.includes('$22.50')`), 10_000, { label: 'the conflict notice shows the newer saved price' })
  assert.equal(await cdp.evaluate(`document.querySelector('${field}').value`), '19.45', 'A price conflict preserves the entered draft')
  assert.equal((await buyerMenuItem())?.priceCents, 2250, 'A stale draft never overwrites the newer persisted buyer price')
  assert.equal(await cdp.evaluate('window.menuQuickFixture.reads'), 1, 'Conflict handling does not reload the merchant console')

  // An explicit second Save after reviewing the conflict applies the draft against the newer price.
  await save()
  await waitFor(() => cdp.evaluate(`document.querySelector('${row} [role=status]')?.textContent.includes('Saved')`), 10_000)
  assert.deepEqual(await cdp.evaluate('window.menuQuickFixture.writes.slice(-2).map(write => write.body)'), [
    { priceCents: 1945, expectedPriceCents: 1827 },
    { priceCents: 1945, expectedPriceCents: 2250 },
  ])
  assert.equal(await cdp.evaluate(`document.querySelector('${field}').value`), '19.45')
  assert.equal((await buyerMenuItem())?.priceCents, 1945, 'The reviewed draft reaches the buyer menu after explicit confirmation')

  await click(cdp, { selector: `${row} button`, text: 'On' })
  await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('${row} button')).some(button => button.textContent.trim() === 'Off')`), 10_000)
  assert.equal(await buyerMenuItem(), undefined, 'A sold-out item is removed from the buyer menu')
  assert.equal(await cdp.evaluate('window.menuQuickFixture.reads'), 1)
  console.log('Merchant menu price, conflict recovery, and availability saves reach the buyer menu without clearing other drafts.')
}
finally {
  await close()
}
