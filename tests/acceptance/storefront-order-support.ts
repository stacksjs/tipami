import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { holdsFor } from './support/wait'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000 })
const { cdp } = browser

try {
  // Exercise the shipped tracking page with a synthetic buyer and read-only API responses.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const answer = data => Promise.resolve(Response.json(data));
      window.issueReads = [];
      window.fetch = (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (pathname === '/api/orders/track/support-fixture') {
          return answer({ data: {
            id: 1, status: 'DELIVERED', orderType: 'PICKUP', placedAt: '2026-12-10T17:00:00Z',
            currency: 'eur', business: { name: 'Fixture Kitchen' }, handoff: { mine: true },
          } });
        }
        if (pathname === '/api/orders/support-fixture/kitchen-messages')
          return location.search.includes('receipt=operator')
            ? Promise.reject(new Error('Kitchen chat offline'))
            : answer({ data: { open: false, messages: [] } });
        if (pathname === '/api/orders/support-fixture/issues') {
          window.issueReads.push(performance.now());
          if (location.search.includes('receipt=mixed')) {
            const issue = { status: 'refund_reimbursed', category: 'missing_item', refundConfirmed: false };
            return answer({ data: [
              { ...issue, id: 2, approvedCents: 450, walletRestoredCents: 125, reimbursement: { method: 'external_transfer', amountCents: 325 } },
              { ...issue, id: 3, approvedCents: 766, walletRestoredCents: 0, reimbursement: { method: 'wallet_credit', amountCents: 766 } },
              { ...issue, id: 4, approvedCents: 550, walletRestoredCents: 0, reimbursement: null },
            ] });
          }
          if (location.search.includes('receipt=operator')) {
            if (window.issueReads.length === 1 || window.issueReads.length === 3)
              return Promise.resolve(new Response(null, { status: 503 }));
            const decided = window.issueReads.length >= 4;
            return answer({ data: [{ id: 8, status: decided ? 'credit_issued' : 'needs_review',
              category: 'missing_item', approvedCents: decided ? 450 : 0, walletRestoredCents: 0, refundConfirmed: false }] });
          }
          if (location.search.includes('receipt=revoked') && window.issueReads.length > 1)
            return Promise.resolve(new Response(null, { status: 403 }));
          const status = window.issueReads.length === 1 ? 'refund_pending' : 'rejected';
          return answer({ data: [{ id: 1, status, category: 'missing_item', approvedCents: 200, walletRestoredCents: 0, refundConfirmed: false }] });
        }
        return request(resource, options);
      };
    })()`,
  })
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: true })
  for (const [locale, external, wallet, restored, total, unavailable] of [
    ['en', 'Reimbursed separately', 'Reimbursed as Tipami wallet credit', 'Returned to your wallet', 'Total returned', 'Reimbursement details unavailable'],
    ['de', 'Separat erstattet', 'Als Tipami-Guthaben erstattet', 'Guthaben zurückgebucht', 'Insgesamt zurückerhalten', 'Details zur Erstattung nicht verfügbar'],
    ['nl', 'Afzonderlijk vergoed', 'Vergoed als Tipami-wallet-tegoed', 'Terug in je wallet', 'Totaal teruggekregen', 'Details van de vergoeding niet beschikbaar'],
  ] as const) {
    await cdp.send('Page.navigate', { url: `${origin}/${locale}/track?code=support-fixture&receipt=mixed` })
    const text = (id: number) => cdp.evaluate<string>(`document.querySelector('[data-support-issue="${id}"]')?.innerText || ''`)
    await waitFor(async () => (await text(2)).includes(external), 20_000, { label: `${locale} reimbursement receipt` })
    const mixed = await text(2)
    const amount = (cents: number) => new Intl.NumberFormat(locale, { style: 'currency', currency: 'EUR', currencyDisplay: 'narrowSymbol' }).format(cents / 100)
    assert.ok(mixed.includes(amount(325)))
    assert.ok(mixed.includes(restored) && mixed.includes(amount(125)))
    assert.ok(mixed.includes(total) && mixed.split(amount(450)).length === 2)
    const single = await text(3)
    assert.ok(single.includes(wallet) && single.split(amount(766)).length === 2)
    assert.ok(!single.includes(restored) && !single.includes(total))
    const missing = await text(4)
    assert.ok(missing.includes(unavailable) && !missing.includes(wallet) && !missing.includes(amount(550)))
    assert.equal(await cdp.evaluate('document.documentElement.scrollWidth'), 320)
  }
  console.log('Receipts separate replacement payments from wallet restoration in English, German and Dutch.')

  const readTimes = () => cdp.evaluate<number[]>('window.issueReads ?? []')
  await cdp.send('Page.navigate', { url: `${origin}/track?code=support-fixture&receipt=operator` })
  const retry = '#order-help [data-support-retry]'
  await click(cdp, retry, { timeoutMs: 15_000 })
  const result = () => cdp.evaluate<string>(`document.querySelector('[data-support-issue="8"]')?.innerText || ''`)
  await waitFor(async () => (await result()).includes('Report received'), 10_000, { label: 'Retry restores the report while kitchen chat is offline' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${retry}')?.offsetWidth)`), false)
  await waitFor(() => cdp.evaluate(`document.querySelector('${retry}')?.innerText.trim() === 'Refresh status'`), 70_000, { label: 'Status refresh is distinct from sending a report' })
  assert.ok((await result()).includes('Report received'))
  assert.ok(await cdp.evaluate(`document.querySelector('#order-help')?.innerText.includes('last saved update')`))
  await click(cdp, retry)
  await waitFor(async () => (await result()).includes('Wallet credit issued'), 10_000, { label: 'Marketplace decision reaches the open buyer receipt' })
  assert.ok((await result()).includes('€4.50'))
  assert.equal((await readTimes()).length, 4)
  assert.equal(await cdp.evaluate('document.documentElement.scrollWidth'), 320)
  console.log('Order support recovers separately from kitchen messages and refreshes the reviewed report.')

  await cdp.send('Page.navigate', { url: `${origin}/track?code=support-fixture&receipt=revoked` })
  await waitFor(() => cdp.evaluate(`!!document.querySelector('[data-support-issue="1"]')?.offsetWidth`), 15_000, { label: 'Authorized report is visible before the owner loses access' })
  await waitFor(() => cdp.evaluate(`window.issueReads.length === 2 && !document.querySelector('[data-support-issue]')?.offsetWidth`), 20_000, { label: 'access loss removes private support details' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${retry}')?.offsetWidth)`), false)

  await cdp.send('Page.navigate', { url: `${origin}/track?code=support-fixture` })
  await waitFor(() => cdp.evaluate('location.search === "?code=support-fixture" && window.issueReads?.length >= 1'), 20_000, { label: 'tracking fetches support for the order owner' })
  await holdsFor(async () => (await readTimes()).length === 1, 1000, 'Loading the first issue does not immediately trigger another request')

  await waitFor(async () => (await readTimes()).length >= 2, 20_000, { label: 'tracking refreshes the pending refund' })
  const [first, second] = await readTimes()
  assert.ok(second - first >= 15_000, 'Pending refunds are polled at intervals of at least 15 seconds')

  await holdsFor(async () => (await readTimes()).length === 2, 16_000, 'A terminal issue stops polling')
  console.log('Tracking waits for the pending refund poll and stops after the terminal response.')
}
finally {
  await browser.close()
}

