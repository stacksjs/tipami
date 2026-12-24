import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { elapse, holdsFor } from './support/wait'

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
        paidCents: paid ? 2001 : 1001, dueCents: paid ? 0 : 1000, mode: 'even',
        shares: [{ number: 1, amountCents: 1001, paid: true, closedOutside: null, itemIds: [] },
          { number: 2, amountCents: 1000, paid, closedOutside: null, itemIds: [] }] });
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
    const more = await cdp.evaluate<string>(`Array.from(document.querySelectorAll('[data-i18n-strings]'), node => JSON.parse(node.dataset.i18nStrings)['table.add_round']).find(Boolean)`)
    assert.equal(more, { en: 'Order more', de: 'Mehr bestellen', nl: 'Meer bestellen' }[lang])
    const euros = new Intl.NumberFormat(lang, { style: 'currency', currency: 'EUR' })
    assert.deepEqual(await amounts(), [euros.format(10.01), euros.format(10)])
    assert.equal(await reads(), lang === 'de' ? 2 : 1)
    assert.ok(await cdp.evaluate(`!document.querySelector('main [role=alert]')`))
    if (lang === 'en') {
      await cdp.evaluate('window.splitReceipt.visibility("hidden")')
      await holdsFor(async () => await reads() === 1, 5600, 'Hidden receipts make no requests')
      await cdp.evaluate('window.splitReceipt.visibility("visible")')
    }
    await cdp.evaluate('window.splitReceipt.settled = true')
    if (lang !== 'en')
      await click(cdp, '[data-refresh-split]')
    await waitFor(async () => (await content()).includes(settled), 9000, { label: `${lang} receipt reflects the final payment` })
    assert.deepEqual(await amounts(), [euros.format(10.01), euros.format(0)])
    assert.equal(await cdp.evaluate(`document.querySelector('${review}')?.getAttribute('href')`), `${lang === 'en' ? '' : `/${lang}`}/places/river-cafe#reviews`)
    assert.ok(await cdp.evaluate(`!document.querySelector('${returnLink}, [data-refresh-split]') && document.documentElement.scrollWidth <= innerWidth`))
    if (lang === 'en') {
      const final = await reads()
      await holdsFor(async () => await reads() === final, 5600, 'Settled receipts stop refreshing')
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

// A slow refund read must survive the next five-second poll.
{
  const groupBrowser = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true } })
  const { cdp } = groupBrowser
  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const request = window.fetch.bind(window)
        const fixture = window.groupReceipt = { reads: 0, writes: 0 }
        window.fetch = async (resource, options) => {
          const path = new URL(resource instanceof Request ? resource.url : resource, location.href).pathname
          if (!path.startsWith('/api/groups/')) return request(resource, options)
          if (!path.endsWith('/split/mine') || (options?.method || 'GET') !== 'GET') {
            fixture.writes++
            if (path.endsWith('/split/place'))
              return new Response('Access denied', { status: 403 })
            return new Response(null, { status: 409 })
          }
          if (path.startsWith('/api/groups/ccc') && !fixture.timedOut) {
            return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
              fixture.timedOut = options.signal.reason.name === 'TimeoutError'
              reject(options.signal.reason)
            }, { once: true }))
          }
          const read = ++fixture.reads
          if (path.startsWith('/api/groups/ddd') && read > 1)
            return new Response(null, { status: 403 })
          const host = path.startsWith('/api/groups/eee')
          const tracking = path.startsWith('/api/groups/ddd')
          if (read === 2)
            await new Promise(resolve => { fixture.release = resolve })
          const status = read === 2 ? 'refunded' : 'paid'
          return Response.json({ data: {
            businessName: 'River Cafe', businessSlug: 'river', status: host ? 'locked' : tracking ? 'ordered' : 'cancelled', fulfilment: 'pickup',
            isHost: host || tracking, trackingToken: tracking ? 'fixture-tracking' : null,
            share: { uuid: '12345678', status, amountCents: 859, currency: 'eur' },
            items: [], diners: [{ rowKey: 'diner-a', name: 'Alex', status, mine: true }],
            receipt: { reference: '12345678', refundedCents: read === 2 ? 859 : 0 },
          } })
        }
      })()`,
    })
    const cleared = async () => {
      await waitFor(() => cdp.evaluate('Boolean(document.querySelector("main [role=alert] button"))'), 9000)
      assert.ok(await cdp.evaluate(`!document.querySelector('[data-group-bill], [data-share-receipt], [data-place-group], a[href*="fixture-tracking"]')
        && !document.body.innerText.includes('River Cafe') && !document.body.innerText.includes('Alex')`), 'A denied group request removes the private bill and its actions')
    }
    await cdp.send('Page.navigate', { url: origin + '/payment/group?group=' + 'd'.repeat(32) })
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('a[href*="fixture-tracking"]'))`), 12_000)
    await cleared()
    assert.equal(await cdp.evaluate('window.groupReceipt.writes'), 0)

    await cdp.send('Page.navigate', { url: origin + '/payment/group?group=' + 'e'.repeat(32) })
    await waitFor(() => cdp.evaluate('Boolean(document.querySelector("[data-place-group]"))'), 12_000)
    await click(cdp, '[data-place-group]')
    await cleared()
    assert.equal(await cdp.evaluate('window.groupReceipt.writes'), 1)
    assert.equal(await cdp.evaluate('window.groupReceipt.reads'), 1, 'Access denial stops automatic refresh')

    await cdp.send('Page.navigate', { url: origin + '/payment/group?group=' + 'b'.repeat(32) })
    const receipt = () => cdp.evaluate<string>(`document.querySelector('[data-share-receipt]')?.innerText || ''`)
    await waitFor(async () => (await receipt()).includes('Paid'), 12_000)
    await waitFor(() => cdp.evaluate('Boolean(window.groupReceipt.release)'), 9000)
    await holdsFor(async () => await cdp.evaluate('window.groupReceipt.reads') === 2, 5500, 'The next poll leaves a slow refund read in flight')
    await cdp.evaluate('window.groupReceipt.release()')
    await waitFor(async () => (await receipt()).includes('Refunded'), 5000)
    assert.ok((await receipt()).includes('12345678'))
    assert.ok(await cdp.evaluate(`Boolean(document.querySelector('[role=status][aria-atomic=true] [data-share-receipt]'))`))
    await Bun.sleep(5500)
    assert.equal(await cdp.evaluate('window.groupReceipt.reads'), 2, 'A fully refunded group stops polling')
    assert.equal(await cdp.evaluate('window.groupReceipt.writes'), 0)
    assert.ok(await cdp.evaluate(`!document.querySelector('[data-share-pay]') && document.documentElement.scrollWidth <= innerWidth`))

    await cdp.send('Page.navigate', { url: origin + '/payment/group?group=' + 'c'.repeat(32) })
    const retry = 'main [role=alert] button'
    await waitFor(() => cdp.evaluate(`window.groupReceipt?.timedOut && document.querySelector('${retry}')?.getClientRects().length`), 28_000)
    // Retry partway through the old mount-time interval. An outstanding
    // background timer would fire early, before the new interval is due.
    await elapse(3000, 'partway through the mount-time poll interval, so a leftover timer would fire before the new one')
    await click(cdp, retry)
    await waitFor(async () => (await receipt()).includes('Paid'), 5000)
    await holdsFor(async () => await cdp.evaluate('window.groupReceipt.reads') === 1, 3000, 'Retry resets the polling interval')
    await cdp.evaluate(`(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })()`)
    await holdsFor(async () => await cdp.evaluate('window.groupReceipt.reads') === 1, 5500, 'Hidden group receipts make no background requests')
    assert.equal(await cdp.evaluate('window.groupReceipt.writes'), 0)
    console.log('Group receipts recover stalled reads and display slow refunds without overlapping requests.')
  }
  finally {
    await groupBrowser.close()
  }
}
