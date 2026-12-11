import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const width = 320
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width, height: 568, mobile: true } })
const { cdp } = browser
const retry = '[data-testid="tracking-retry"]'

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const fixture = { reads: 0, recovered: false };
      window.trackingFixture = fixture;
      const snapshot = (status, orderType) => Response.json({ data: {
        id: 1, status, orderType, placedAt: '2026-12-10T17:00:00Z',
        business: { name: 'Fixture Kitchen' }, currency: 'eur',
      } });
      window.fetch = async (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (pathname === '/api/orders/track/tracking-missing-fixture')
          return new Response(null, { status: 404 });
        if (pathname === '/api/orders/track/tracking-refresh-fixture') {
          fixture.reads++;
          return fixture.reads === 1 ? snapshot('PROCESSING', 'DINE_IN') : new Response(null, { status: 503 });
        }
        if (pathname === '/api/orders/tracking/events')
          return new Response(null, { status: 503 });
        if (pathname !== '/api/orders/track/tracking-retry-fixture')
          return request(resource, options);
        fixture.reads++;
        if (!fixture.recovered) {
          if (document.documentElement?.lang === 'de')
            throw new TypeError('Fixture transport disconnected');
          return new Response(null, { status: 503 });
        }
        return snapshot('DELIVERED', 'PICKUP');
      };
    })()`,
  })

  for (const [prefix, lang, failure, label] of [
    ['', 'en', 'Could not load tracking details.', 'Try again'],
    ['/de', 'de', 'Die Bestellverfolgung konnte nicht geladen werden.', 'Erneut versuchen'],
    ['/nl', 'nl', 'De bestelstatus kon niet worden geladen.', 'Opnieuw proberen'],
  ] as const) {
    await cdp.send('Page.navigate', { url: `${origin}${prefix}/track?code=tracking-retry-fixture` })
    const text = await waitFor(() => cdp.evaluate<string>(`document.documentElement?.lang === ${JSON.stringify(lang)}
      && document.querySelector(${JSON.stringify(retry)})?.textContent.trim()`), 12_000, { label: `${lang} shows a retry after the first tracking error` })
    assert.equal(text, label)
    assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(retry)})?.parentElement.querySelector('[role=status]')?.textContent.trim()`), failure)
    const target = await cdp.evaluate<{ width: number, height: number, left: number, right: number }>(`(() => {
      const { width, height, left, right } = document.querySelector(${JSON.stringify(retry)}).getBoundingClientRect();
      return { width, height, left, right };
    })()`)
    assert.ok(target.width >= 44 && target.height >= 44 && target.left >= 0 && target.right <= width, `${lang} has a usable Retry target on a 320px display`)
    const reads = await cdp.evaluate<number>('window.trackingFixture.reads')
    await cdp.evaluate('window.trackingFixture.recovered = true')
    await click(cdp, { selector: retry, text: label })
    await waitFor(() => cdp.evaluate(`window.trackingFixture.reads > ${reads}
      && document.querySelector('#main-content h1')?.textContent.trim()
      && document.querySelector('#main-content')?.textContent.includes('Fixture Kitchen')
      && !document.querySelector(${JSON.stringify(retry)})`), 10_000, { label: `${lang} restores the tracking view and removes Retry` })
  }

  await cdp.send('Page.navigate', { url: `${origin}/track?code=tracking-missing-fixture` })
  await waitFor(() => cdp.evaluate(`document.querySelector('main .storefront-empty[role=status]')?.textContent.includes('No order with that code.')`), 12_000, { label: 'a confirmed 404 reports the missing order' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(retry)}))`), false)

  await cdp.send('Page.navigate', { url: `${origin}/track?code=tracking-refresh-fixture` })
  const headline = () => cdp.evaluate<string>(`document.querySelector('#main-content h1')?.textContent.trim()`)
  const confirmed = await waitFor(headline, 12_000, { label: 'the initial tracked order is visible' })
  await waitFor(() => cdp.evaluate('window.trackingFixture?.reads >= 2'), 12_000, { label: 'the next tracking poll receives the simulated outage' })
  await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  assert.equal(await headline(), confirmed, 'A failed refresh preserves the last confirmed order status')
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(retry)}))`), false)
  console.log('Tracking distinguishes a temporary outage from a missing order and retries in English, German, and Dutch.')
}
finally {
  await browser.close()
}
