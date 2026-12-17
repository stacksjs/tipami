import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2] ?? 'http://127.0.0.1:17247').origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } })
const { cdp } = browser

try {
  // Control the second diner's timing while exercising the compiled storefront.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const fixture = window.splitReceipt = {
        reads: 0, settled: false, billReads: 0,
        visibility(value) {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value });
          document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
        }
      };
      const code = 'a'.repeat(32);
      const reference = '12345678-1234-4234-8234-123456789abc';
      const tablePath = '/t/' + code + '?bill=' + reference;
      const bill = paid => ({ tabId: 57, reference, currency: 'eur', totalCents: 2001,
        paidCents: paid ? 2001 : 1001, mode: 'even',
        shares: [{ number: 1, amountCents: 1001, paid: true, itemIds: [] },
          { number: 2, amountCents: 1000, paid, itemIds: [] }] });
      window.fetch = async (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (url.pathname === '/api/dine-checkout/cs_test_splitreceipt') {
          fixture.reads++;
          if (location.pathname.startsWith('/de/') && fixture.reads === 1)
            return new Response(null, { status: 503 });
          if (fixture.revoked)
            return new Response(null, { status: 404 });
          const paid = fixture.settled;
          return Response.json({ data: { name: 'River Cafe', status: 'paid', shareNumber: 1,
            amountCents: 1001, bill: bill(paid), tablePath: paid ? null : tablePath,
            reviewPath: paid ? '/places/river-cafe#reviews' : null } });
        }
        if (url.pathname === '/api/table-sessions/' + code) {
          fixture.billReads++;
          if (url.searchParams.get('bill') !== reference)
            return new Response(null, { status: 404 });
          return Response.json({ data: { bill: bill(true), rounds: [], table: { seats: 2 },
            tab: { id: 57, status: 'closed' }, business: { currency: 'eur' } } });
        }
        return request(resource, options);
      };
    })()`,
  })
  const reads = () => cdp.evaluate<number>('window.splitReceipt.reads')
  const content = () => cdp.evaluate<string>('document.querySelector("main")?.innerText ?? ""')
  const amounts = () => cdp.evaluate<string[]>(`Array.from(document.querySelectorAll('main dl[aria-live] dd'), cell => cell.innerText.trim())`)
  const returnLink = 'main a[href*="?bill="]'
  const review = 'main a[href$="#reviews"]'
  for (const [lang, settled] of [['en', 'The whole tab has been paid.'], ['de', 'Die gesamte Rechnung ist bezahlt.'], ['nl', 'De hele rekening is betaald.']] as const) {
    await cdp.send('Page.navigate', { url: `${origin}/${lang}/t?checkout=cs_test_splitreceipt` })
    if (lang === 'de') {
      await click(cdp, '[data-retry-table]', { timeoutMs: 12_000 })
    }
    const stale = await waitFor(() => cdp.evaluate<string | undefined>(`document.querySelector('${returnLink}')?.href`), 15_000, { label: 'The first diner can return to the same bill' })
    const euros = new Intl.NumberFormat(lang, { style: 'currency', currency: 'EUR' })
    assert.deepEqual(await amounts(), [euros.format(10.01), euros.format(10)])
    assert.equal(await reads(), lang === 'de' ? 2 : 1)
    assert.ok(await cdp.evaluate(`!document.querySelector('main [role=alert]')`))
    if (lang === 'en') {
      await cdp.evaluate('window.splitReceipt.visibility("hidden")')
      await Bun.sleep(5600)
      assert.equal(await reads(), 1, 'Hidden receipts make no requests')
      await cdp.evaluate('window.splitReceipt.visibility("visible")')
    }
    await cdp.evaluate('window.splitReceipt.settled = true')
    if (lang !== 'en')
      await click(cdp, '[data-refresh-split]')
    await waitFor(async () => (await content()).includes(settled), 9000, { label: `${lang} receipt reflects the final payment` })
    assert.deepEqual(await amounts(), [euros.format(10.01), euros.format(0)])
    assert.equal(await cdp.evaluate(`document.querySelector('${review}')?.getAttribute('href')`), '/places/river-cafe#reviews')
    assert.ok(await cdp.evaluate(`!document.querySelector('${returnLink}, [data-refresh-split]') && document.documentElement.scrollWidth <= innerWidth`))
    if (lang === 'en') {
      const final = await reads()
      await Bun.sleep(5600)
      assert.equal(await reads(), final, 'Settled receipts stop refreshing')
      await cdp.send('Page.navigate', { url: stale })
      await waitFor(async () => (await content()).includes(settled), 10_000, { label: 'A saved return link requests the original bill' })
      assert.equal(await cdp.evaluate('window.splitReceipt.billReads'), 1)
    }
  }
  await cdp.send('Page.navigate', { url: origin + '/t?checkout=cs_test_splitreceipt' })
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector("[data-refresh-split]"))'), 10_000)
  await cdp.evaluate('window.splitReceipt.revoked = true')
  await click(cdp, '[data-refresh-split]')
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector("main [role=alert]"))'), 10_000)
  assert.ok(!(await content()).includes('River Cafe'), 'An unauthorized receipt is cleared')
  assert.ok(await cdp.evaluate(`!document.querySelector('${returnLink}, [data-retry-table]')`))
  console.log('Split receipts follow the final payment, pause when hidden and keep the original bill on return.')
}
finally {
  await browser.close()
}
