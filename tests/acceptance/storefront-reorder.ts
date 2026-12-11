import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const businessSlug = 'nonna-pia'
const menuResponse = await fetch(`${origin}/api/businesses/${businessSlug}/menu`, { signal: AbortSignal.timeout(15_000) })
assert.equal(menuResponse.status, 200)
const { data: menu } = await menuResponse.json() as {
  data: {
    business: { name: string, currency: string }
    sections: Array<{ items: Array<{ id: number, name: string, priceCents: number, availableAtMenuTime?: boolean }> }>
  }
}
const item = menu.sections.flatMap(section => section.items).find(entry => entry.availableAtMenuTime !== false)
assert(item, 'The public demo menu includes an available item')
const orderId = 91
const excluded = 'Fixture unavailable side'
const line = {
  productId: item.id, name: item.name, quantity: 2, unitPriceCents: item.priceCents,
  modifierIds: [], modifierNames: [], notes: 'Reorder fixture note',
}
const cart = {
  ok: true, sourceOrderId: orderId, businessSlug, businessName: menu.business.name,
  currency: menu.business.currency, fulfilment: 'pickup', lines: [line], unavailableItems: [{ name: excluded, reason: 'Sold out' }],
  estimatedSubtotalCents: line.quantity * line.unitPriceCents,
}
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } })
const { cdp } = browser

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const respond = data => Promise.resolve(Response.json(data));
      const cart = ${JSON.stringify(cart)};
      const orderId = ${orderId};
      window.fetch = (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (pathname === '/api/orders/mine')
          return respond({ data: [{
            id: orderId, status: 'DELIVERED', orderType: 'PICKUP', placedAt: '2026-12-10T17:00:00Z',
            businessSlug: cart.businessSlug, businessName: cart.businessName, items: [cart.lines[0].name],
            itemCount: 2, totalCents: cart.estimatedSubtotalCents, currency: cart.currency, canReorder: true,
          }] });
        if (pathname === '/api/orders/reorder-shortcuts')
          return respond({ data: [{ orderId, businessSlug: cart.businessSlug, businessName: cart.businessName, totalCents: cart.estimatedSubtotalCents, currency: cart.currency, itemSummary: cart.lines[0].name }] });
        if (pathname === '/api/orders/track/reorder-fixture')
          return respond({ data: {
            id: orderId, status: 'DELIVERED', orderType: 'PICKUP', placedAt: '2026-12-10T17:00:00Z',
            currency: cart.currency, business: { name: cart.businessName }, handoff: { mine: true },
          } });
        if (pathname === '/api/orders/reorder-fixture/kitchen-messages')
          return respond({ data: { open: false, messages: [] } });
        if (pathname === '/api/orders/reorder-fixture/issues')
          return respond({ data: [], reorderOrderId: orderId });
        if (pathname === '/api/orders/' + orderId + '/reorder') {
          if (options?.method !== 'POST')
            return Promise.resolve(new Response(null, { status: 405 }));
          return respond({ data: cart });
        }
        return request(resource, options);
      };
    })()`,
  })

  const shortcut = 'section[aria-labelledby="quick-reorder-title"] button'
  const basketKey = JSON.stringify(`tipami.cart.${businessSlug}`)
  await cdp.send('Page.navigate', { url: origin + '/orders' })
  await waitFor(() => cdp.evaluate('location.pathname === "/orders"'))
  const pending = { savedAt: Date.now(), placementKey: 'reorder-fixture-pending', attemptPending: true, lines: [line] }
  await cdp.evaluate(`localStorage.setItem(${basketKey}, ${JSON.stringify(JSON.stringify(pending))})`)
  await click(cdp, { selector: shortcut, text: 'Reorder' })
  await waitFor(() => cdp.evaluate(`document.querySelector('section[aria-labelledby="quick-reorder-title"] [role="status"]')?.textContent.includes('Retry checkout')`),
    15_000, { label: 'reorder explains the pending checkout even without a wallet balance' })
  assert.equal(await cdp.evaluate(`location.pathname`), '/orders')
  assert.deepEqual(await cdp.evaluate(`JSON.parse(localStorage.getItem(${basketKey}))`), pending, 'Reorder preserves an unconfirmed placement')

  for (const { page, label, selector, destination } of [
    { page: '/orders', label: 'Reorder', selector: shortcut, destination: '/places/' },
    { page: '/orders', label: 'Reorder', selector: `[data-testid="orders-reorder-${orderId}"]`, destination: '/places/' },
    { page: '/de/track?code=reorder-fixture', label: 'Erneut bestellen', selector: 'button', destination: '/de/places/' },
  ]) {
    await cdp.send('Page.navigate', { url: origin + page })
    const path = page.split('?')[0]
    await waitFor(() => cdp.evaluate(`location.pathname === ${JSON.stringify(path)}`), 15_000)
    await cdp.evaluate(`localStorage.removeItem(${JSON.stringify(`tipami.cart.${businessSlug}`)})`)
    try {
      await click(cdp, { selector, text: label })
    }
    catch (error) {
      console.error('Reorder control diagnostics', await cdp.evaluate(`(() => {
        const control = document.querySelector(${JSON.stringify(selector)});
        return {
          path: location.pathname,
          control: control?.outerHTML,
          history: Array.from(document.querySelectorAll('[data-buyer-order]')).map(order => order.getAttribute('data-buyer-order')),
          main: document.querySelector('main')?.innerText.slice(0, 450),
        };
      })()`), cdp.errors)
      throw error
    }

    await waitFor(() => cdp.evaluate(`location.pathname === ${JSON.stringify(destination + businessSlug)}`), 20_000, { label: 'reorder opens the correct store in the original language' })
    const stored = await cdp.evaluate<{ lines: Array<{ productId: number, quantity: number, unitCents: number, notes: string }>, currency: string } | null>(
      `JSON.parse(localStorage.getItem(${JSON.stringify(`tipami.cart.${businessSlug}`)}))`,
    )
    assert(stored, 'Reorder prepares the cart that the store reads')
    assert.equal(stored.currency, cart.currency)
    assert.equal(stored.lines.length, 1)
    assert.equal(stored.lines[0]!.productId, line.productId)
    assert.equal(stored.lines[0]!.quantity, line.quantity)
    assert.equal(stored.lines[0]!.unitCents, line.unitPriceCents)
    await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('.checkout-lines')).some(list => list.getClientRects().length && list.textContent.includes(${JSON.stringify(line.notes)}))`), 15_000, { label: 'the restored basket opens with the original item note' })
    const unavailableHeading = path.startsWith('/de') ? 'Diese Artikel konnten nicht hinzugefügt werden:' : 'These items could not be added:'
    const unavailable = await waitFor(() => cdp.evaluate<string>(`document.querySelector('[data-testid="cart-reorder-unavailable"]')?.textContent.trim()`))
    assert(unavailable.includes(unavailableHeading) && unavailable.includes(excluded), 'The basket identifies the unavailable item in the buyer’s language')
  }
  console.log('All storefront reorder actions open the rebuilt basket, identify unavailable items, and preserve pending checkout.')
}
finally {
  await browser.close()
}
