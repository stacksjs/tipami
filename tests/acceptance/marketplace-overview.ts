import type { Cdp } from '@stacksjs/testing/browser'
import { strict as assert } from 'node:assert'
import { click, waitFor } from '@stacksjs/testing/browser'

export async function verifyMarketplaceOverview(cdp: Cdp, origin: string) {
  const panel = 'section[aria-labelledby=marketplace-overview]'
  const ready = (label: string) => waitFor(() => cdp.evaluate(`document.querySelector('#marketplace-overview')?.innerText === ${JSON.stringify(label)}
    && document.querySelector('[data-work=deliveryIssues] strong')?.innerText.trim()
    && document.querySelector('${panel} [data-overview-updated]')?.innerText.trim()`), 20_000, { label })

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
        return Response.json({ data: { deliveryIssues: 0, orderSupport: 0, paymentReview: window.cancellations ?? 0, reversals: 0, destination: 0, wallet: 0, groups: window.groups ?? 0, dineIn: 0, claims: 0, farmBoxHolds: 0, reviewFlags: 0, processing: 0 } });
      if (!window.failRefresh)
        return new Promise(resolve => { window.failRefresh = () => resolve(new Response(null, { status: 503 })); });
      return Response.json({ data: { deliveryIssues: 2, orderSupport: 3, paymentReview: 8, reversals: 13, destination: 9, wallet: 10, groups: 11, dineIn: 12, claims: 4, farmBoxHolds: 5, reviewFlags: 6, processing: 7 } });
    };
  })()`)
  const refresh = () => click(cdp, { selector: panel + ' button', text: 'Refresh' })
  await refresh()
  await waitFor(() => cdp.evaluate('Boolean(window.liveCounts)'), 20_000, { label: 'Authenticated overview response' })
  await ready('Open work')
  const counts = await cdp.evaluate<Record<string, number>>('window.liveCounts')
  const queues = ['deliveryIssues', 'orderSupport', 'paymentReview', 'reversals', 'destination', 'wallet', 'groups', 'dineIn', 'farmBoxHolds', 'claims', 'reviewFlags']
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
  assert.deepEqual(await cdp.evaluate(`[...document.querySelectorAll('[data-work] strong')].map(el => el.innerText)`), ['2', '3', '8', '13', '9', '10', '11', '12', '5', '4', '6'])
  assert.equal(await cdp.evaluate(`document.querySelector('${panel} > a')?.innerText.replace(/\\s+/g, ' ').trim()`), 'Refunds in progress 7')
  await cdp.evaluate('window.emptyQueue = true; window.cancellations = 1')
  await refresh()
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-work=paymentReview] strong')?.innerText === '1'
    && !document.querySelector('${panel}').innerText.includes('No open items in these queues.')`), 10_000, { label: 'Cancellations alone keep the work queue open' })
  const hideEmpty = '#marketplace-hide-empty'
  const visibleWork = () => cdp.evaluate<string[]>(`[...document.querySelectorAll('[data-work]')].filter(link => link.offsetWidth).map(link => link.dataset.work)`)
  assert.equal(await cdp.evaluate(`document.querySelector('${hideEmpty}')?.checked`), false)
  await click(cdp, hideEmpty)
  await waitFor(async () => (await visibleWork()).length === 1, 5000)
  assert.deepEqual(await visibleWork(), ['paymentReview'])
  await cdp.evaluate('window.cancellations = 0; window.groups = 1')
  await refresh()
  await waitFor(() => cdp.evaluate(`document.querySelector('[data-work=groups] strong')?.innerText === '1'
    && !document.querySelector('${panel}').innerText.includes('No open items in these queues.')`), 10_000, { label: 'A group alone keeps the work queue open' })
  assert.deepEqual(await visibleWork(), ['groups'])
  await cdp.evaluate('window.groups = 0')
  await refresh()
  await waitFor(() => cdp.evaluate(`document.querySelector('${panel}')?.innerText.includes('No open items in these queues.')
    && document.querySelector('${hideEmpty}')?.checked`), 10_000, { label: 'Filtered queues show the empty state' })
  assert.deepEqual(await visibleWork(), [])
  await click(cdp, hideEmpty)
  await waitFor(() => cdp.evaluate(`document.querySelectorAll('[data-work] strong').length === ${queues.length}
    && [...document.querySelectorAll('[data-work] strong')].every(el => el.innerText === '0')
    && !document.querySelector('${panel} > a')`), 10_000, { label: 'Refresh clears completed work and processing refunds' })
  await verifyOverviewRefresh(cdp)
  await cdp.send('Page.navigate', { url: origin + '/marketplace' })
  await ready('Open work')
  const issues = 'section[aria-labelledby=marketplace-delivery-issues]'
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      if (new URLSearchParams(location.search).get('section') !== 'deliveryIssues') return;
      const fetch = window.fetch.bind(window);
      window.recoveries = [];
      window.fetch = async (resource, options) => {
        const request = new Request(resource, options);
        const path = new URL(request.url).pathname;
        if (path === '/api/admin/delivery-issues')
          return Response.json({ data: [], canRecover: true, handovers: window.recoveries.length ? [] : [{ orderId: 72, businessName: 'Harbor Kitchen', round: 2 }] });
        if (path.startsWith('/api/admin/restaurant-handovers/')) {
          window.recoveries.push({ path, method: request.method, body: await request.json() });
          return Response.json({ data: { ok: true } });
        }
        return fetch(resource, options);
      };
    })()`,
  })
  await click(cdp, '[data-work=deliveryIssues]')
  await waitFor(() => cdp.evaluate(`document.querySelector('${issues}')?.innerText.includes('Harbor Kitchen')`), 10_000, { label: 'Locked restaurant delivery' })
  await click(cdp, { selector: issues + ' button', text: 'Issue a new PIN' })
  await waitFor(() => cdp.evaluate(`[...document.querySelectorAll('[role=alertdialog]')].some(el => el.innerText.includes('Verify the buyer and restaurant independently') && el.innerText.includes('72'))`), 10_000, { label: 'Confirm both parties and the affected order' })
  assert.deepEqual(await cdp.evaluate('window.recoveries'), [])
  await click(cdp, { selector: '[role=alertdialog] button', text: 'Issue a new PIN' })
  await waitFor(() => cdp.evaluate(`document.querySelector('${issues}')?.innerText.includes('No unresolved delivery issues.')`), 10_000, { label: 'Refresh locked deliveries after confirmation' })
  assert.deepEqual(await cdp.evaluate('window.recoveries'), [{
    path: '/api/admin/restaurant-handovers/72/recover', method: 'POST', body: { confirmation: 'buyer_and_restaurant_verified', round: 2 },
  }])
  for (const [locale, label, width] of [['nl', 'Openstaande taken', 1280], ['de', 'Offene Aufgaben', 320]] as const) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: width === 320 })
    await cdp.send('Page.navigate', { url: origin + '/marketplace?section=overview&orderId=123&locale=' + locale })
    await ready(label)
    assert.equal(await cdp.evaluate(`document.querySelector('[data-work=paymentReview] span')?.innerText`),
      locale === 'de' ? 'Offene Zahlungen bei Stornierungen' : 'Openstaande betalingen bij annuleringen')
    assert.ok(await cdp.evaluate(`(() => {
      const label = document.querySelector('#marketplace-auto-refresh')?.closest('label')
      const rect = label?.getBoundingClientRect()
      return rect?.height >= 44 && rect.left >= 0 && rect.right <= innerWidth && label.innerText.includes('30')
    })()`), locale + ' refresh toggle fits and states the cadence')
    const filterLabel = locale === 'de' ? 'Leere Warteschlangen ausblenden' : 'Lege wachtrijen verbergen'
    assert.ok(await cdp.evaluate(`(() => {
      const label = document.querySelector('#marketplace-hide-empty')?.closest('label')
      const rect = label?.getBoundingClientRect()
      return rect?.height >= 44 && rect.left >= 0 && rect.right <= innerWidth && label.innerText.trim() === ${JSON.stringify(filterLabel)}
    })()`), locale + ' queue filter fits and has a localized label')
    assert.ok(await cdp.evaluate(`[...document.querySelectorAll('[data-work]')].every(link => {
      const rect = link.getBoundingClientRect();
      const name = link.querySelector('span');
      const target = ['groups', 'dineIn', 'destination', 'wallet', 'reversals'].includes(link.dataset.work)
        ? 'paymentReview&panel=' + link.dataset.work : link.dataset.work
      return rect.left >= 0 && rect.right <= innerWidth && rect.height >= 44
        && name.scrollWidth <= name.clientWidth && link.search === '?section=' + target + '&locale=${locale}';
    })`), locale + ' links open unfiltered queues and fit the viewport')
  }
  for (const [key, heading] of [
    ['groups', 'marketplace-group-payments'], ['destination', 'marketplace-destination-settlements'],
    ['wallet', 'marketplace-wallet-transfers'], ['dineIn', 'marketplace-dine-refunds'],
    ['reversals', 'marketplace-reversals'],
  ]) {
    await click(cdp, '[data-work=' + key + ']')
    await waitFor(() => cdp.evaluate(`(() => {
      const title = document.getElementById('${heading}')
      if (!title || document.activeElement !== title || title.closest('[lang]')?.lang !== 'de') return false
      const rect = title.getBoundingClientRect()
      return rect.top >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth
        && title.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
    })()`), 20_000, { label: 'Overview focuses the visible ' + key + ' queue' })
    await click(cdp, '.marketplace-language[hreflang=nl]')
    await waitFor(() => cdp.evaluate(`new URLSearchParams(location.search).get('panel') === '${key}'
      && document.activeElement?.id === '${heading}'
      && document.activeElement.closest('[lang]')?.lang === 'nl'`), 20_000, { label: 'Changing language keeps focus on the ' + key + ' queue' })
    await cdp.send('Page.navigate', { url: origin + '/marketplace?section=overview&orderId=123&locale=de' })
    await ready('Offene Aufgaben')
  }
  await click(cdp, '[data-work=paymentReview]')
  await waitFor(() => cdp.evaluate(`document.querySelector('#marketplace-payment-review')?.closest('[lang]')?.lang === 'de'
    && document.querySelector('#marketplace-work-queue')?.value === 'paymentReview'
    && !new URLSearchParams(location.search).has('orderId')`), 20_000, { label: 'Open Payment Review without an order filter' })
  await cdp.send('Page.navigate', { url: origin + '/marketplace?section=overview&orderId=123&locale=de' })
  await ready('Offene Aufgaben')
  await click(cdp, '[data-work=orderSupport]')
  await waitFor(() => cdp.evaluate(`new URLSearchParams(location.search).get('section') === 'orderSupport'
    && !new URLSearchParams(location.search).has('orderId')
    && document.querySelector('#marketplace-order-support')?.closest('[lang]')?.lang === 'de'
    && document.querySelector('#marketplace-work-queue')?.value === 'orderSupport'
    && document.querySelector('#marketplace-order-support')?.innerText.trim()`), 20_000)
}

async function verifyOverviewRefresh(cdp: Cdp) {
  const toggle = '#marketplace-auto-refresh'
  const count = '[data-work=deliveryIssues] strong'
  assert.equal(await cdp.evaluate(`document.querySelector('${toggle}')?.checked`), true)
  await cdp.evaluate(`(() => {
    const fetch = window.fetch.bind(window)
    window.overviewReads = []
    window.setOverviewVisibility = value => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value })
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    }
    window.fetch = async (resource, options) => {
      const request = new Request(resource, options)
      if (new URL(request.url).pathname !== '/api/admin/marketplace-overview')
        return fetch(resource, options)
      const reads = window.overviewReads
      reads.push(request.signal)
      if (reads.length === 1)
        return new Promise(resolve => { window.releaseOverview = () => resolve(Response.json({ data: { ...window.liveCounts, deliveryIssues: 99 } })) })
      if (reads.length === 4 || reads.length === 5) {
        const counts = Object.fromEntries(Object.keys(window.liveCounts).map(key => [key, 0]))
        if (reads.length === 5)
          return Response.json({ data: counts })
        return new Promise(resolve => {
          window.clearLastItem = () => resolve(Response.json({ data: { ...counts, processing: 1 } }))
        })
      }
      return Response.json({ data: { ...window.liveCounts, deliveryIssues: reads.length } })
    }
    document.querySelector('[data-work=deliveryIssues]').focus()
  })()`)
  await waitFor(() => cdp.evaluate('typeof window.releaseOverview === "function"'), 40_000, { label: 'Visible overview checks for new work without a click' })
  assert.equal(await cdp.evaluate(`document.querySelector('${count}')?.innerText`), '0')
  assert.equal(await cdp.evaluate('document.activeElement.dataset.work'), 'deliveryIssues')
  await cdp.evaluate('window.setOverviewVisibility("hidden")')
  await waitFor(() => cdp.evaluate('window.overviewReads[0].aborted'), 5000, { label: 'Hiding the overview cancels a pending count request' })
  await cdp.evaluate('window.setOverviewVisibility("visible")')
  await waitFor(() => cdp.evaluate(`document.querySelector('${count}')?.innerText === '2'`), 5000)
  await cdp.evaluate('window.releaseOverview()')
  await click(cdp, toggle)
  await cdp.evaluate('window.setOverviewVisibility("hidden")')
  await cdp.evaluate('window.setOverviewVisibility("visible")')
  assert.equal(await cdp.evaluate('window.overviewReads.length'), 2)
  assert.equal(await cdp.evaluate(`document.querySelector('${count}')?.innerText`), '2')
  await click(cdp, toggle)
  await waitFor(() => cdp.evaluate(`document.querySelector('${count}')?.innerText === '3'`), 5000)
  // Resume automatic updates and hold the response until the operator focuses the link.
  await click(cdp, toggle)
  await waitFor(() => cdp.evaluate(`!document.querySelector('${toggle}').checked`), 5000)
  await click(cdp, '#marketplace-hide-empty')
  await click(cdp, toggle)
  await waitFor(() => cdp.evaluate('typeof window.clearLastItem === "function"'), 5000, { label: 'Resuming requests new counts' })
  await cdp.evaluate("document.querySelector('[data-work=deliveryIssues]').focus()")
  assert.equal(await cdp.evaluate('document.activeElement.dataset.work'), 'deliveryIssues')
  await cdp.evaluate('window.clearLastItem()')
  await waitFor(() => cdp.evaluate(`document.querySelector('section[aria-labelledby=marketplace-overview] > a span')?.innerText === '1'
    && window.overviewReads.length === 4`), 5000, { label: 'Filtered overview received the next counts' })
  assert.equal(await cdp.evaluate('document.activeElement.dataset.work'), 'deliveryIssues')
  assert.equal(await cdp.evaluate(`document.querySelector('${count}')?.innerText`), '0')
  await cdp.evaluate("document.querySelector('#marketplace-hide-empty').focus()")
  await waitFor(() => cdp.evaluate(`!document.querySelector('[data-work]')
    && document.querySelector('section[aria-labelledby=marketplace-overview] > a span')?.innerText === '1'`),
    5000, { label: 'Cleared queue disappears on blur and processing refunds remain visible' })
  const refunds = 'section[aria-labelledby=marketplace-overview] > a'
  await cdp.evaluate(`document.querySelector('${refunds}').focus()`)
  assert.ok(await cdp.evaluate(`document.activeElement.matches('${refunds}')`))
  await cdp.evaluate('window.setOverviewVisibility("hidden")')
  await cdp.evaluate('window.setOverviewVisibility("visible")')
  await waitFor(() => cdp.evaluate(`window.overviewReads.length === 5
    && document.querySelector('${refunds} span')?.innerText !== '1'`), 5000, { label: 'Final refund finished in the background' })
  assert.ok(await cdp.evaluate(`document.activeElement.matches('${refunds}')`), 'The last refund clearing must not move keyboard focus')
  assert.equal(await cdp.evaluate(`document.activeElement.querySelector('span')?.innerText`), '0')
  await cdp.evaluate("document.querySelector('#marketplace-hide-empty').focus()")
  await waitFor(() => cdp.evaluate(`!document.querySelector('${refunds}')`), 5000, { label: 'Completed refunds disappear on blur' })
  await cdp.evaluate(`(() => {
    const fetch = window.fetch.bind(window)
    window.expiredReads = 0
    window.fetch = (resource, options) => {
      if (new URL(resource instanceof Request ? resource.url : resource, location.href).pathname !== '/api/admin/marketplace-overview')
        return fetch(resource, options)
      window.expiredReads++
      return Promise.resolve(Response.json({ message: 'Session expired' }, { status: 401 }))
    }
    window.setOverviewVisibility('hidden')
  })()`)
  await cdp.evaluate('window.setOverviewVisibility("visible")')
  const signIn = '.marketplace-shell [role=alert] a[href^="/login"]'
  await waitFor(() => cdp.evaluate(`!!document.querySelector('${signIn}')?.offsetWidth && !document.querySelector('[data-work]')`),
    5000, { label: 'Session expiry removes all counts and offers sign-in' })
  await cdp.evaluate('window.setOverviewVisibility("hidden")')
  await cdp.evaluate('window.setOverviewVisibility("visible")')
  assert.equal(await cdp.evaluate('window.expiredReads'), 1)
  console.log('Marketplace updates open work, preserves focus, cancels hidden reads and stops on pause or access loss.')
}
