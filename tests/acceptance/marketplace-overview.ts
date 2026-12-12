import type { Cdp } from '@stacksjs/testing/browser'
import { strict as assert } from 'node:assert'
import { click, waitFor } from '@stacksjs/testing/browser'

export async function verifyMarketplaceOverview(cdp: Cdp, origin: string) {
  const panel = 'section[aria-labelledby=marketplace-overview]'
  const ready = (label: string) => waitFor(() => cdp.evaluate(`document.querySelector('#marketplace-overview')?.innerText === ${JSON.stringify(label)}
    && document.querySelector('[data-work=deliveryIssues] strong')?.innerText.trim()
    && document.querySelector('${panel} [role=status] span')?.innerText.trim()`), 20_000, { label })

  await cdp.send('Page.navigate', { url: origin + '/marketplace' })
  await ready('Open work')
  const counts = await cdp.evaluate(`(async () => {
    const response = await fetch('/api/admin/marketplace-overview', { cache: 'no-store' });
    return (await response.json()).data;
  })()`)
  assert.deepEqual(counts, { deliveryIssues: 0, orderSupport: 0, claims: 0, farmBoxHolds: 0, reviewFlags: 0, processing: 0 })
  assert.ok(await cdp.evaluate(`document.querySelector('${panel}').innerText.includes('No open items in these queues.')
    && document.querySelectorAll('[data-work]').length === 5
    && [...document.querySelectorAll('[data-work] strong')].every(el => el.innerText === '0')`))

  // Hold the refresh open, fail once, then return new work in this document only.
  await cdp.evaluate(`(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (resource, options) => {
      if (new URL(resource instanceof Request ? resource.url : resource, location.href).pathname !== '/api/admin/marketplace-overview')
        return fetch(resource, options);
      if (!window.failRefresh)
        return new Promise(resolve => { window.failRefresh = () => resolve(new Response(null, { status: 503 })); });
      return Promise.resolve(Response.json({ data: { deliveryIssues: 2, orderSupport: 3, claims: 4, farmBoxHolds: 5, reviewFlags: 6, processing: 7 } }));
    };
  })()`)
  await click(cdp, { selector: panel + ' button', text: 'Refresh' })
  await waitFor(() => cdp.evaluate(`typeof window.failRefresh === 'function' && !document.querySelector('#marketplace-overview')`), 10_000)
  await cdp.evaluate('window.failRefresh()')
  const retry = '.marketplace-shell [role=alert] button'
  await waitFor(() => cdp.evaluate(`document.querySelector('${retry}')?.innerText.trim() === 'Try again'`), 10_000)
  await click(cdp, retry)
  await ready('Open work')
  assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-work] strong')].map(el => el.innerText)`), ['2', '3', '5', '4', '6'])
  assert.equal(await cdp.evaluate(`document.querySelector('${panel} > a')?.innerText.replace(/\\s+/g, ' ').trim()`), 'Refunds in progress 7')
  for (const [locale, label, width] of [['nl', 'Openstaande taken', 1280], ['de', 'Offene Aufgaben', 320]] as const) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: width === 320 })
    await cdp.send('Page.navigate', { url: origin + '/marketplace?section=overview&orderId=123&locale=' + locale })
    await ready(label)
    assert.ok(await cdp.evaluate(`[...document.querySelectorAll('[data-work]')].every(link => {
      const rect = link.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.height >= 44
        && link.search === '?section=' + link.dataset.work + '&locale=${locale}';
    })`), locale + ' links open unfiltered queues and fit the viewport')
  }
  await click(cdp, '[data-work=orderSupport]')
  await waitFor(() => cdp.evaluate(`new URLSearchParams(location.search).get('section') === 'orderSupport'
    && !new URLSearchParams(location.search).has('orderId')
    && document.querySelector('#marketplace-order-support')?.closest('[lang]')?.lang === 'de'
    && document.querySelector('#marketplace-work-queue')?.value === 'orderSupport'
    && document.querySelector('#marketplace-order-support')?.innerText.trim()`), 20_000)
}
