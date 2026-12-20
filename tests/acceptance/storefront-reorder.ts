import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { WALLET_CHANGED } from '../../resources/functions/session'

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
        if (pathname === '/api/checkout/attempts/reorder-fixture-pending') {
          window.receiptLookups = (window.receiptLookups || 0) + 1;
          return Promise.resolve(Response.json({}, { status: 503 }));
        }
        if (pathname === '/api/orders/mine')
          return respond({ data: [{
            id: orderId, status: 'DELIVERED', orderType: 'PICKUP', placedAt: '2026-12-10T17:00:00Z',
            businessSlug: cart.businessSlug, businessName: cart.businessName, items: [cart.lines[0].name],
            itemCount: 2, totalCents: cart.estimatedSubtotalCents, currency: cart.currency, canReorder: true,
          }] });
        if (location.hash === '#refresh' && pathname === '/api/orders/reorder-shortcuts')
          return respond({ data: (window.reorderIds || [92, 91, 93]).map(id => ({
            orderId: id, businessSlug: 'kitchen-' + id, businessName: 'Kitchen ' + id,
            totalCents: cart.estimatedSubtotalCents, currency: cart.currency, itemSummary: cart.lines[0].name,
          })) });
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
  await cdp.send('Page.navigate', { url: origin + '/orders#refresh' })
  const buttons = `document.querySelectorAll('${shortcut}')`
  await waitFor(() => cdp.evaluate(`${buttons}.length === 3`))
  await cdp.evaluate(`${buttons}[1].focus()`)
  assert(await cdp.evaluate(`document.activeElement === ${buttons}[1]`), 'Focus the second restaurant before refreshing')
  for (const ids of [[94, 92, 91, 93], [93, 91, 92, 94], [91, 92]]) {
    await cdp.evaluate(`window.reorderIds = ${JSON.stringify(ids)}; window.dispatchEvent(new Event('${WALLET_CHANGED}'))`)
    await waitFor(() => cdp.evaluate(`Array.from(${buttons}, button => button.parentElement.querySelector('p').textContent.trim()).join() === ${JSON.stringify(ids.map(id => 'Kitchen ' + id).join())}`))
    assert(await cdp.evaluate(`document.activeElement === ${buttons}[${ids.indexOf(orderId)}]`), `A wallet refresh keeps keyboard focus on the same order in ${ids.join(', ')}`)
  }
  await cdp.send('Page.navigate', { url: origin + '/orders?reorder' })
  const basketKey = JSON.stringify(`tipami.cart.${businessSlug}`)
  await waitFor(() => cdp.evaluate('location.pathname === "/orders" && location.search === "?reorder"'))
  const pending = { savedAt: Date.now(), placementKey: 'reorder-fixture-pending', attemptPending: true, lines: [line] }
  await cdp.evaluate(`localStorage.setItem(${basketKey}, ${JSON.stringify(JSON.stringify(pending))})`)
  await click(cdp, { selector: shortcut, text: 'Reorder' })
  await waitFor(() => cdp.evaluate(`document.querySelector('section[aria-labelledby="quick-reorder-title"] [role="status"]')?.textContent.includes('Retry checkout')`),
    15_000, { label: 'reorder explains the pending checkout even without a wallet balance' })
  assert.equal(await cdp.evaluate(`location.pathname`), '/orders')
  assert.deepEqual(await cdp.evaluate(`JSON.parse(localStorage.getItem(${basketKey}))`), pending, 'Reorder preserves an unconfirmed placement')

  const card = `[data-cart-slug="${businessSlug}"]`
  const primary = `${card} .multi-cart-primary`
  for (const [prefix, label] of [['', 'Check your order'], ['/de', 'Bestellung prüfen'], ['/nl', 'Controleer je bestelling']] as const) {
    await cdp.send('Page.navigate', { url: origin + prefix + '/carts' })
    try {
      await waitFor(() => cdp.evaluate<boolean>(`location.pathname === '${prefix}/carts'
        && document.querySelector('${primary}')?.innerText.trim() === ${JSON.stringify(label)}`),
      15_000, { label: `Carts offers receipt recovery in ${prefix || '/en'}` })
    }
    catch (error) {
      console.error('Carts diagnostics', await cdp.evaluate(`({
        path: location.pathname,
        text: document.querySelector('main')?.innerText.slice(0, 350),
        action: document.querySelector('${primary}')?.outerHTML,
      })`), cdp.errors)
      throw error
    }
    assert.equal(await cdp.evaluate(`document.querySelector('${primary}').getAttribute('href')`), `${prefix}/places/${businessSlug}?openCart=1#menu`)
    assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${card} [data-cart-menu]'))`), false)
    assert(await cdp.evaluate('document.documentElement.scrollWidth <= innerWidth'))
  }

  const draft = { ...pending, attemptPending: false }
  await cdp.evaluate(`localStorage.setItem(${basketKey}, ${JSON.stringify(JSON.stringify(draft))})`)
  await cdp.send('Page.navigate', { url: origin + '/carts' })
  await waitFor(() => cdp.evaluate(`document.querySelector('${primary}')?.innerText.trim() === 'View cart'
    && document.querySelector('main')?.innerText.includes('1 store · 2 items')`), 12_000)
  await click(cdp, `${card} [data-cart-menu] > button`)
  await click(cdp, { selector: `${card} [data-cart-menu] button`, text: 'Remove cart' })
  const undo = '[data-testid="cart-undo-bar"] button'
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${undo}')) && !localStorage.getItem(${basketKey})`))
  // A checkout in a different tab writes its pending record before Undo.
  await cdp.evaluate(`localStorage.setItem(${basketKey}, ${JSON.stringify(JSON.stringify(pending))})`)
  await click(cdp, undo)
  await waitFor(() => cdp.evaluate(`document.querySelector('${primary}')?.innerText.trim() === 'Check your order'`))
  assert.deepEqual(await cdp.evaluate(`JSON.parse(localStorage.getItem(${basketKey}))`), pending)
  await click(cdp, primary)
  await waitFor(() => cdp.evaluate(`window.receiptLookups === 1
    && document.querySelector('[data-checkout-recovery] button')?.getClientRects().length > 0`),
  15_000, { label: 'an unavailable receipt opens the retry panel directly from Carts' })
  assert.deepEqual(await cdp.evaluate(`JSON.parse(localStorage.getItem(${basketKey}))`), pending)
  console.log('Carts preserves an unconfirmed order through Reorder, Remove and Undo in a 320px browser.')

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
