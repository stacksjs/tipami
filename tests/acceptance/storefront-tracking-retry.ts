import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { storefrontStylesheet } from './storefront-stylesheet'
import { holdsFor } from './support/wait'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const width = 320
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width, height: 568, mobile: true } })
const { cdp } = browser
const retry = '[data-testid="tracking-retry"]'

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const timeout = window.setTimeout.bind(window);
      const lifecycle = location.search.includes('tracking-visible-fixture') || location.search.includes('tracking-refund-fixture');
      // Keep the two production cadences distinct while testing them at browser-test speed.
      if (lifecycle)
        window.setTimeout = (fn, delay, ...args) => timeout(fn, delay === 5000 ? 800 : delay === 60000 ? 1600 : delay, ...args);
      const fixture = {
        reads: 0, recovered: false, status: 'PROCESSING', refund: 'pending', streamOpened: 0, streamClosed: 0,
        setVisibility(value) {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value });
          document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
        },
      };
      window.trackingFixture = fixture;
      const snapshot = (status, orderType, extra) => Response.json({ data: {
        id: 1, status, orderType, placedAt: '2026-12-10T17:00:00Z',
        business: { name: 'Fixture Kitchen' }, currency: 'eur', ...extra,
      } });
      window.fetch = async (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (pathname === '/api/orders/track/tracking-missing-fixture') {
          fixture.reads++;
          return new Response(null, { status: 404 });
        }
        if (pathname === '/api/orders/track/tracking-refresh-fixture') {
          fixture.reads++;
          return fixture.reads === 1 ? snapshot('PROCESSING', 'DINE_IN') : new Response(null, { status: 503 });
        }
        if (pathname === '/api/orders/track/tracking-visible-fixture') {
          fixture.reads++;
          return snapshot(fixture.status, 'PICKUP');
        }
        if (pathname === '/api/orders/track/tracking-refund-fixture') {
          fixture.reads++;
          return snapshot('CANCELLED', 'PICKUP', { cancellationPayment: fixture.refund, handoff: { mine: true } });
        }
        if (pathname === '/api/orders/tracking/events' && lifecycle) {
          fixture.streamOpened++;
          return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
            fixture.streamClosed++;
            reject(options.signal.reason);
          }, { once: true }));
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

  const helpTarget = () => cdp.evaluate<string>(`document.querySelector('[data-testid="tracking-quick-actions"] > a')?.getAttribute('href')`)
  const subjects = { en: 'Tipami order', de: 'Tipami-Bestellung', nl: 'Tipami-bestelling' }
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
    const target = await waitFor(() => cdp.evaluate<{ width: number, height: number, left: number, right: number } | null>(`(() => {
      const button = document.querySelector(${JSON.stringify(retry)});
      const stylesheet = new RegExp(${JSON.stringify('^' + storefrontStylesheet.source + '$')});
      const style = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .find(link => stylesheet.test(link.getAttribute('href')));
      if (document.readyState !== 'complete' || !style?.sheet || !button?.getClientRects().length)
        return null;
      const { width, height, left, right } = button.getBoundingClientRect();
      return { width, height, left, right };
    })()`), 10_000, { label: `${lang} Retry is laid out with the storefront stylesheet` })
    assert.ok(target.width >= 44 && target.height >= 44 && target.left >= 0 && target.right <= width,
      `${lang} has a usable Retry target on a 320px display, measured ${JSON.stringify(target)}`)
    const reads = await cdp.evaluate<number>('window.trackingFixture.reads')
    await cdp.evaluate('window.trackingFixture.recovered = true')
    await click(cdp, { selector: retry, text: label })
    await waitFor(() => cdp.evaluate(`window.trackingFixture.reads > ${reads}
      && document.querySelector('#main-content h1')?.textContent.trim()
      && document.querySelector('#main-content')?.textContent.includes('Fixture Kitchen')
      && !document.querySelector(${JSON.stringify(retry)})`), 10_000, { label: `${lang} restores the tracking view and removes Retry` })
    const help = new URL(await helpTarget())
    assert.equal(help.protocol, 'mailto:')
    assert.ok(help.pathname.includes('@'))
    assert.deepEqual([...help.searchParams], [['subject', subjects[lang]]], 'Support gets the localized subject without the tracking code')
  }

  await cdp.send('Page.navigate', { url: `${origin}/track?code=tracking-missing-fixture` })
  await waitFor(() => cdp.evaluate(`window.trackingFixture?.reads > 0
    && document.querySelector('main .storefront-empty[role=status]')?.getClientRects().length
    && document.querySelector('main .storefront-empty[role=status]').textContent.includes('No order with that code.')`), 12_000, { label: 'a confirmed 404 reports the missing order' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(retry)}))`), false)

  await cdp.send('Page.navigate', { url: `${origin}/track?code=tracking-refresh-fixture` })
  // The page arrives with every state in its markup, hidden until its script starts, so read only what is on screen.
  const headline = () => cdp.evaluate<string>(`Array.from(document.querySelectorAll('#main-content h1')).find(node => node.getClientRects().length)?.textContent.trim()`)
  const confirmed = await waitFor(headline, 12_000, { label: 'the initial tracked order is visible' })
  await waitFor(() => cdp.evaluate('window.trackingFixture?.reads >= 2'), 12_000, { label: 'the next tracking poll receives the simulated outage' })
  await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  assert.equal(await headline(), confirmed, 'A failed refresh preserves the last confirmed order status')
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(retry)}))`), false)

  await cdp.send('Page.navigate', { url: `${origin}/track?code=tracking-visible-fixture` })
  await waitFor(() => cdp.evaluate('window.trackingFixture?.reads === 1 && window.trackingFixture.streamOpened === 1'), 12_000, { label: 'the active order opens its tracking stream' })
  await cdp.evaluate(`window.trackingFixture.setVisibility('hidden')`)
  await waitFor(() => cdp.evaluate('window.trackingFixture.streamClosed === 1'), 4_000, { label: 'a hidden receipt closes its stream' })
  await holdsFor(() => cdp.evaluate('window.trackingFixture.reads === 1'), 1_050, 'A hidden receipt stops polling')
  await cdp.evaluate(`window.trackingFixture.status = 'SHIPPED'; window.trackingFixture.setVisibility('visible')`)
  await waitFor(async () => await headline() === 'Ready for pickup', 4_000, { label: 'returning to the receipt immediately refreshes the pickup status' })
  assert.equal(await cdp.evaluate('window.trackingFixture.streamOpened'), 2, 'The visible receipt reopens its stream')
  await cdp.evaluate(`window.trackingFixture.status = 'DELIVERED'`)
  await waitFor(() => cdp.evaluate('window.trackingFixture.streamClosed === 2'), 4_000, { label: 'pickup completion closes the reopened stream' })
  const completedReads = await cdp.evaluate<number>('window.trackingFixture.reads')
  await cdp.evaluate(`window.trackingFixture.setVisibility('hidden')`)
  await cdp.evaluate(`window.trackingFixture.setVisibility('visible')`)
  await holdsFor(async () => await cdp.evaluate('window.trackingFixture.reads') === completedReads, 1_050, 'A completed order does not restart polling on return')

  await cdp.send('Page.navigate', { url: `${origin}/track?code=tracking-refund-fixture` })
  const refundStatus = (text: string) => cdp.evaluate(`Array.from(document.querySelectorAll('main p[role=status]')).some(node => node.getClientRects().length && node.textContent.includes(${JSON.stringify(text)}))`)
  await waitFor(() => refundStatus('checking your payment'), 12_000, { label: 'the cancellation receipt shows the pending payment' })
  assert.equal(await helpTarget(), undefined, 'a cancelled order hides the active order controls')
  await cdp.evaluate(`window.trackingFixture.refund = 'review'`)
  await waitFor(() => refundStatus('reviewing your payment'), 3_000, { label: 'the active refund refreshes to payment review' })
  const reviewReads = await cdp.evaluate<number>('window.trackingFixture.reads')
  await cdp.evaluate(`window.trackingFixture.refund = 'refunded'`)
  await holdsFor(async () => await cdp.evaluate('window.trackingFixture.reads') === reviewReads, 1_050, 'Payment review uses the slower settlement cadence')
  await waitFor(() => refundStatus('Refund complete'), 3_000, { label: 'a later refund confirmation reaches the receipt' })
  const refundedReads = await cdp.evaluate<number>('window.trackingFixture.reads')
  await cdp.evaluate(`window.trackingFixture.refund = 'review'; window.trackingFixture.setVisibility('hidden')`)
  await holdsFor(async () => await cdp.evaluate('window.trackingFixture.reads') === refundedReads, 1_750, 'A hidden receipt also pauses confirmed refund monitoring')
  await cdp.evaluate(`window.trackingFixture.setVisibility('visible')`)
  await waitFor(() => refundStatus('reviewing your payment'), 3_000, { label: 'returning detects that a confirmed refund was put back in review' })
  console.log('Tracking recovers from an outage in all three locales and resumes a visible receipt without polling in the background.')
}
finally {
  await browser.close()
}
