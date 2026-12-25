import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { holdsFor } from './support/wait'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } })
const { cdp } = browser
const banner = '[data-testid="home-live-order-banner"]'

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const timeout = window.setTimeout.bind(window);
      // Advance the Home polling cadence without changing browser navigation timers.
      if (location.pathname === '/') {
        window.setTimeout = (callback, delay, ...args) => timeout(callback, delay === 30000 ? 1000 : delay, ...args);
      }
      const fixture = {
        listReads: 0, trackingReads: 0, aborted: 0, hold: true, release: null, locations: [],
        setVisibility(value) {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value });
          document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
        },
      };
      const live = { status: 'PROCESSING', trackingToken: 'home-active-order-fixture' };
      window.homeOrderFixture = fixture;
      window.fetch = async (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (pathname === '/api/orders/mine') {
          fixture.listReads++;
          fixture.locations.push(location.pathname);
          if (fixture.hold) {
            await new Promise((resolve, reject) => {
              const signal = options?.signal;
              const cancel = () => {
                fixture.aborted++;
                reject(signal.reason);
              };
              if (signal?.aborted) {
                cancel();
                return;
              }
              signal?.addEventListener('abort', cancel, { once: true });
              fixture.release = () => {
                signal?.removeEventListener('abort', cancel);
                resolve();
              };
            });
          }
          return Response.json({ data: [live] });
        }
        if (pathname === '/api/orders/track/' + live.trackingToken) {
          fixture.trackingReads++;
          if (fixture.trackingReads === 2)
            return new Response(null, { status: 503 });
          const status = ['PROCESSING', '', 'SHIPPED', 'DELIVERED'][fixture.trackingReads - 1] ?? 'DELIVERED';
          return Response.json({ data: {
            changes: { items: status === 'PROCESSING', address: false },
            status, orderType: 'PICKUP', business: { slug: 'nonna-pia', name: 'Fixture Kitchen' },
          } });
        }
        return request(resource, options);
      };
    })()`,
  })

  await cdp.send('Page.navigate', { url: origin + '/' })
  await waitFor(() => cdp.evaluate('window.homeOrderFixture?.listReads === 1'), 15_000, { label: 'Home requests the buyer’s active order' })
  const visibility = (value: 'hidden' | 'visible') => cdp.evaluate(`window.homeOrderFixture.setVisibility(${JSON.stringify(value)})`)
  for (const value of ['hidden', 'visible', 'hidden', 'visible'] as const)
    await visibility(value)
  assert.equal(await cdp.evaluate('window.homeOrderFixture.listReads'), 1, 'Repeated visibility events share the pending read')
  await cdp.evaluate('window.homeOrderFixture.hold = false; window.homeOrderFixture.release()')
  const heading = () => cdp.evaluate<string | undefined>(`document.querySelector(${JSON.stringify(banner)})?.querySelector('h2, h3')?.textContent.trim()`)
  await waitFor(heading, 4_000, { label: 'Home displays the active order' })
  const editLinks = () => cdp.evaluate<string[]>(`Array.from(document.querySelectorAll('a[href*="&edit="]')).filter(a => a.getClientRects().length).map(a => a.getAttribute("href"))`)
  assert.deepEqual(await editLinks(), ['/track?code=home-active-order-fixture&edit=items'])
  const preparing = await heading()
  await visibility('hidden')
  await holdsFor(async () => await cdp.evaluate('window.homeOrderFixture.listReads') === 1, 1250, 'Home pauses polling while hidden')
  await visibility('visible')
  await waitFor(() => cdp.evaluate('window.homeOrderFixture.trackingReads === 2'), 4_000, { label: 'the first refresh after returning receives 503' })
  assert.equal(await heading(), preparing, 'Home retains the last confirmed status during an outage')
  await waitFor(async () => await heading() === 'Ready for pickup', 4_000, { label: 'Home automatically recovers and shows the latest status' })
  assert.deepEqual(await editLinks(), [], 'Ready for pickup no longer offers item changes')
  await waitFor(async () => await cdp.evaluate('window.homeOrderFixture.trackingReads === 4') && !await heading(), 4_000, { label: 'Home removes an order after pickup' })
  await holdsFor(async () => await cdp.evaluate('window.homeOrderFixture.listReads') === 4, 1250, 'Home stops polling a completed order')

  await cdp.evaluate('window.homeOrderFixture.hold = true')
  await visibility('hidden')
  await visibility('visible')
  await waitFor(() => cdp.evaluate('window.homeOrderFixture.listReads === 5'), 4_000, { label: 'Home starts an order refresh after visibility changes' })
  await click(cdp, 'a[href="/search"]')
  await waitFor(() => cdp.evaluate('location.pathname === "/search" && document.querySelector("main input[type=search]")'), 15_000, { label: 'the storefront navigates to Search' })
  // Search is on screen a moment before Home is torn down behind it.
  await waitFor(() => cdp.evaluate('window.homeOrderFixture.aborted > 0'), 4_000, { label: 'navigation aborts the in-flight Home refresh' })
  const retained = await cdp.evaluate<{ aborted: number, locations: string[] }>('window.homeOrderFixture')
  assert.deepEqual(retained.locations, ['/', '/', '/', '/', '/'], 'Only Home asks for the live order')
  assert.equal(retained.aborted, 1, 'Navigation aborts the in-flight Home refresh once')
  assert.equal(await cdp.evaluate('window.homeOrderFixture.trackingReads'), 4, 'The closed page does not request the order details')
  console.log('Home recovers active order polling after an outage, stops at completion, and cancels pending work on navigation.')
}
finally {
  await browser.close()
}
