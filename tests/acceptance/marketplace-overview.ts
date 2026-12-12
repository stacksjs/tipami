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
  // Compare the rendered counters with the same response even when live work changes.
  await cdp.evaluate(`(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (resource, options) => {
      if (new URL(resource instanceof Request ? resource.url : resource, location.href).pathname !== '/api/admin/marketplace-overview')
        return fetch(resource, options);
      if (!window.liveCounts) {
        const response = await fetch(resource, options);
        window.liveCounts = (await response.clone().json()).data;
        return response;
      }
      if (window.emptyQueue)
        return Response.json({ data: { deliveryIssues: 0, orderSupport: 0, claims: 0, farmBoxHolds: 0, reviewFlags: 0, processing: 0 } });
      if (!window.failRefresh)
        return new Promise(resolve => { window.failRefresh = () => resolve(new Response(null, { status: 503 })); });
      return Response.json({ data: { deliveryIssues: 2, orderSupport: 3, claims: 4, farmBoxHolds: 5, reviewFlags: 6, processing: 7 } });
    };
  })()`)
  const refresh = () => click(cdp, { selector: panel + ' button', text: 'Refresh' })
  await refresh()
  await waitFor(() => cdp.evaluate('Boolean(window.liveCounts)'), 20_000, { label: 'Authenticated overview response' })
  await ready('Open work')
  const counts = await cdp.evaluate<Record<string, number>>('window.liveCounts')
  const queues = ['deliveryIssues', 'orderSupport', 'farmBoxHolds', 'claims', 'reviewFlags']
  assert.deepEqual(Object.keys(counts).sort(), [...queues, 'processing'].sort())
  assert.ok(Object.values(counts).every(count => Number.isSafeInteger(count) && count >= 0))
  assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-work]')].map(link =>
    [link.dataset.work, link.querySelector('strong').innerText])`), queues.map(key => [key, counts[key].toLocaleString('en')]))
  assert.equal(await cdp.evaluate(`document.querySelector('${panel} > a span')?.innerText ?? null`),
    counts.processing ? counts.processing.toLocaleString('en') : null)

  await refresh()
  await waitFor(() => cdp.evaluate(`typeof window.failRefresh === 'function' && !document.querySelector('#marketplace-overview')`), 10_000)
  await cdp.evaluate('window.failRefresh()')
  const retry = '.marketplace-shell [role=alert] button'
  await waitFor(() => cdp.evaluate(`document.querySelector('${retry}')?.innerText.trim() === 'Try again'`), 10_000)
  await click(cdp, retry)
  await ready('Open work')
  assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-work] strong')].map(el => el.innerText)`), ['2', '3', '5', '4', '6'])
  assert.equal(await cdp.evaluate(`document.querySelector('${panel} > a')?.innerText.replace(/\\s+/g, ' ').trim()`), 'Refunds in progress 7')
  await cdp.evaluate('window.emptyQueue = true')
  await refresh()
  await waitFor(() => cdp.evaluate(`document.querySelector('${panel}')?.innerText.includes('No open items in these queues.')
    && document.querySelectorAll('[data-work] strong').length === 5
    && [...document.querySelectorAll('[data-work] strong')].every(el => el.innerText === '0')
    && !document.querySelector('${panel} > a')`), 10_000, { label: 'Refresh clears completed work and processing refunds' })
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
