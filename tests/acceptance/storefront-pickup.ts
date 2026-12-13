import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

const origin = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247').origin
assert.equal(new URL(origin).hostname, '127.0.0.1', 'The pickup journey mutates only a disposable local demo')
const slug = 'nonna-pia'
const dish = 'Bread and Oil'
const checkout = (step: string) => `[data-checkout-step="${step}"]`
const options = { shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } }
const merchant = await launch(options)

try {
  const kitchen = merchant.cdp
  await kitchen.send('Page.navigate', { url: origin + '/account' })
  for (const [type, value] of [['email', 'nonna@tipami.test'], ['password', DEMO_PASSWORD]] as const) {
    await click(kitchen, `main form input[type=${type}]`)
    await kitchen.send('Input.insertText', { text: value })
  }
  await click(kitchen, 'main form button[type=submit]')
  await waitFor(() => kitchen.evaluate('Boolean(localStorage.getItem("tipami.auth"))'), 15_000, { label: 'the seeded merchant signs in' })

  // Open the disposable restaurant through its normal settings for today's local time.
  const weekday = new Intl.DateTimeFormat('en', { timeZone: 'America/Los_Angeles', weekday: 'short' }).format(new Date())
  const dayOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday)
  const hours = await kitchen.evaluate<number>(`(async () => {
    const token = document.cookie.match(/(?:^|;\\s*)X-CSRF-Token=([^;]+)/)?.[1];
    const response = await fetch('/api/manage/${slug}/hours', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-csrf-token': token, Authorization: 'Bearer ' + localStorage.getItem('tipami.auth') },
      body: JSON.stringify({ dayOfWeek: ${dayOfWeek}, isClosed: false, opensAt: 0, closesAt: 1440 }),
    });
    return response.status;
  })()`)
  assert.equal(hours, 200)

  const board = () => kitchen.evaluate<{ active: { id: number, status: string, awaitingPayment: boolean, items: { name: string, quantity: number }[] }[], completed: { id: number, status: string }[] }>(`
    fetch('/api/merchant/${slug}/board', {
      headers: { Authorization: 'Bearer ' + localStorage.getItem('tipami.auth') }, cache: 'no-store',
    }).then(async response => {
      if (!response.ok) throw new Error('Kitchen board returned ' + response.status);
      return (await response.json()).data;
    })`)
  const before = new Set((await board()).active.map(order => order.id))

  const buyer = await launch(options)
  try {
    const { cdp } = buyer
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const request = window.fetch.bind(window);
        const attempts = window.pickupAttempts = [];
        window.fetch = async (resource, options) => {
          const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
          const response = await request(resource, options);
          if (url.pathname !== '/api/orders' || options?.method !== 'POST')
            return response;
          const { placementKey, expectedTotalCents, fulfilment } = JSON.parse(options.body);
          const data = (await response.clone().json()).data;
          attempts.push({ placementKey, expectedTotalCents, fulfilment, status: response.status, data });
          if (attempts.length === 1 && response.status === 201)
            throw new TypeError('The response was lost after order creation');
          return response;
        };
      })()`,
    })
    await cdp.send('Page.navigate', { url: origin + '/places/' + slug })
    await click(cdp, `button[aria-label="Add ${dish}"]`, { timeoutMs: 25_000 })
    await click(cdp, '[data-testid="place-floating-view-cart"]')
    await click(cdp, { selector: `${checkout('cart')} .checkout-foot button`, text: 'Go to checkout' })
    await click(cdp, { selector: `${checkout('addons')} .checkout-foot button`, text: 'No thanks' })
    await click(cdp, { selector: `${checkout('checkout')} .segmented button > span`, text: 'Pickup' })
    await click(cdp, `${checkout('checkout')} .checkout-foot button`)
    await waitFor(() => cdp.evaluate(`document.querySelector('${checkout('review')}')?.textContent.includes(${JSON.stringify(dish)})`),
      15_000, { label: 'the buyer reviews the pickup and its item' })
    const retry = '[data-checkout-recovery] button'
    await click(cdp, { selector: retry, text: 'Retry checkout' }, { timeoutMs: 20_000 })

    const receiptLink = '[data-order-receipt] a[href^="/track?"]'
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${receiptLink}'))`), 15_000, { label: 'checkout retry recovers the original buyer receipt' })
    const [first, retryAttempt] = await cdp.evaluate<Array<{
      placementKey: string
      expectedTotalCents: number
      fulfilment: string
      status: number
      data: { orderId: number, trackingToken: string, pricing: { totalCents: number } }
    }>>('window.pickupAttempts')
    assert(first && retryAttempt)
    assert.equal(await cdp.evaluate('window.pickupAttempts.length'), 2)
    assert.deepEqual([first.status, retryAttempt.status], [201, 200], 'The app creates once and replays the submitted order')
    assert.equal(first.fulfilment, 'pickup')
    assert.equal(first.expectedTotalCents, first.data.pricing.totalCents)
    assert.equal(retryAttempt.placementKey, first.placementKey)
    assert.deepEqual(retryAttempt.data, first.data)
    const { orderId, trackingToken } = first.data
    const added = (await board()).active.filter(order => !before.has(order.id))
    assert.deepEqual(added.map(order => [order.id, order.status, order.awaitingPayment]), [[orderId, 'PENDING', false]])

    await click(cdp, receiptLink)
    await waitFor(() => cdp.evaluate(`new URLSearchParams(location.search).get('code') === ${JSON.stringify(trackingToken)}`), 15_000)
    const expectTracking = (heading: string) => waitFor(
      () => cdp.evaluate(`document.querySelector('main h1[aria-live=polite]')?.textContent.trim() === ${JSON.stringify(heading)}`),
      25_000, { label: `the same buyer receipt shows ${heading}` },
    )
    await expectTracking('Order received')
    await cdp.send('Page.navigate', { url: origin + '/' })
    await click(cdp, `a[href="/track?code=${trackingToken}&edit=items"]`, { timeoutMs: 20_000 })
    await click(cdp, `[data-order-change="items"] button[aria-label="Add ${dish}"]`, { timeoutMs: 20_000 })
    await click(cdp, '[data-order-change-confirm]:not([disabled])')
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-order-change="done"]')?.innerText.includes("Your order was updated.")`),
      15_000, { label: 'the buyer adds a second dish to the same receipt' })
    await click(cdp, '[data-order-change="done"] button')
    const pending = (await board()).active.filter(order => !before.has(order.id))
    assert.deepEqual(pending.map(order => order.id), [orderId])
    assert.equal(pending[0]!.items.filter(item => item.name === dish).reduce((sum, item) => sum + item.quantity, 0), 2)

    await kitchen.send('Page.navigate', { url: origin + '/kitchen?business=' + slug })
    const ticket = `article[data-order-id="${orderId}"]`
    await waitFor(() => kitchen.evaluate(`document.querySelector('${ticket}')?.textContent.includes(${JSON.stringify(dish)})`),
      20_000, { label: 'the kitchen receives the exact guest pickup and its dish' })
    for (const [action, status] of [['Start cooking', 'Preparing your order…'], ['Ready', 'Ready for pickup'], ['Picked up', 'Picked up']]) {
      await click(kitchen, { selector: `${ticket} button.storefront-cta`, text: action! })
      await expectTracking(status!)
    }
    assert.equal(await cdp.evaluate('document.querySelectorAll("[data-order-change-open=items]").length'), 0)
    const completed = await board()
    assert.equal(completed.active.some(order => order.id === orderId), false)
    assert.equal(completed.completed.find(order => order.id === orderId)?.status, 'DELIVERED')
    console.log('A browser pickup survived a lost checkout response, reached the kitchen once, and tracked the same order through handoff.')
  }
  finally {
    await buyer.close()
  }
}
finally {
  await merchant.close()
}
