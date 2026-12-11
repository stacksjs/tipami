import { strict as assert } from 'node:assert'
import { launch, waitFor } from '@stacksjs/testing/browser'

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
          return answer({ data: { open: false, messages: [] } });
        if (pathname === '/api/orders/support-fixture/issues') {
          window.issueReads.push(performance.now());
          const status = window.issueReads.length === 1 ? 'refund_pending' : 'rejected';
          return answer({ data: [{ id: 1, status, category: 'missing_item', approvedCents: 200, walletRestoredCents: 0, refundConfirmed: false }] });
        }
        return request(resource, options);
      };
    })()`,
  })
  const readTimes = () => cdp.evaluate<number[]>('window.issueReads ?? []')
  await cdp.send('Page.navigate', { url: `${origin}/track?code=support-fixture` })
  await waitFor(async () => (await readTimes()).length >= 1, 20_000, { label: 'tracking fetches support for the order owner' })
  await Bun.sleep(1000)
  assert.equal((await readTimes()).length, 1, 'Loading the first issue does not immediately trigger another request')

  await waitFor(async () => (await readTimes()).length >= 2, 20_000, { label: 'tracking refreshes the pending refund' })
  const [first, second] = await readTimes()
  assert.ok(second - first >= 15_000, 'Pending refunds are polled at intervals of at least 15 seconds')

  await Bun.sleep(16_000)
  assert.equal((await readTimes()).length, 2, 'A terminal issue stops polling')
  console.log('Tracking waits for the pending refund poll and stops after the terminal response.')
}
finally {
  await browser.close()
}

