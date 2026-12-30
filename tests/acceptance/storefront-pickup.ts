import type { Cdp } from '@stacksjs/testing/browser'
import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import jsQR from 'jsqr'
import { verifyGroupPickup } from './support/storefront-group-order'
import { holdsFor } from './support/wait'
import { signInOnWeb } from './support/sign-in'

const origin = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247').origin
assert.equal(new URL(origin).hostname, '127.0.0.1', 'The pickup journey mutates only a disposable local demo')
const slug = 'nonna-pia'
const dish = 'Bread and Oil'
const checkout = (step: string) => `[data-checkout-step="${step}"]`
const options = { shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } }
const merchant = await launch(options)

try {
  const kitchen = merchant.cdp
  await signInOnWeb(kitchen, 'nonna@tipami.test', { origin, label: 'the seeded merchant signs in' })

  // Open the disposable restaurant all day, every day, through its normal
  // settings. Opening only today's weekday raced midnight in Los Angeles: a run
  // that crossed it found the kitchen closed halfway through.
  const hours = await kitchen.evaluate<number[]>(`(async () => {
    const token = document.cookie.match(/(?:^|;\\s*)X-CSRF-Token=([^;]+)/)?.[1];
    const statuses = [];
    for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek++) {
      const response = await fetch('/api/manage/${slug}/hours', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': token },
        body: JSON.stringify({ dayOfWeek, isClosed: false, opensAt: 0, closesAt: 1440 }),
      });
      statuses.push(response.status);
    }
    return statuses;
  })()`)
  assert.deepEqual(hours, [200, 200, 200, 200, 200, 200, 200])

  const board = () => kitchen.evaluate<{ active: { id: number, status: string, awaitingPayment: boolean, items: { name: string, quantity: number, modifiers: string[], notes: string }[] }[], completed: { id: number, status: string }[] }>(`
    fetch('/api/merchant/${slug}/board', {
      cache: 'no-store',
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
        const lookups = window.pickupAttemptLookups = [];
        window.pickupSubmissions = 0;
        window.fetch = async (resource, options) => {
          const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
          if (url.pathname === '/api/orders' && options?.method === 'POST')
            window.pickupSubmissions++;
          const response = await request(resource, options);
          if (url.pathname.startsWith('/api/checkout/attempts/') && (!options?.method || options.method === 'GET')) {
            const payload = await response.clone().json().catch(() => null);
            lookups.push({ pathname: url.pathname, status: response.status, state: payload?.data?.state, orderId: payload?.data?.receipt?.orderId });
          }
          if (url.pathname !== '/api/orders' || options?.method !== 'POST')
            return response;
          const { placementKey, expectedTotalCents, fulfilment } = JSON.parse(options.body);
          const data = (await response.clone().json()).data;
          attempts.push({ placementKey, expectedTotalCents, fulfilment, status: response.status, data });
          if (attempts.length === 1 && response.status === 201) {
            const visitor = new Headers(options.headers).get('x-visitor');
            window.readSubmittedAttempt = async () => {
              const res = await request('/api/checkout/attempts/' + encodeURIComponent(placementKey), {
                headers: { 'x-visitor': visitor }, credentials: 'same-origin', cache: 'no-store',
              });
              const { data } = await res.json();
              return { state: data?.state, orderId: data?.receipt?.orderId, private: res.headers.get('cache-control') };
            };
            throw new TypeError('The response was lost after order creation');
          }
          return response;
        };
      })()`,
    })
    await cdp.send('Page.navigate', { url: origin + '/places/' + slug })
    await click(cdp, `button[aria-label="Add ${dish}"]`, { timeoutMs: 25_000 })
    // Reopen a saved attempt whose time has elapsed and whose placement
    // never reached the server. The lookup goes to the real local API.
    const saved = await cdp.evaluate<{ placementKey: string, before: number }>(`(() => {
      const key = 'tipami.cart.${slug}'
      const draft = JSON.parse(localStorage.getItem(key))
      localStorage.setItem(key, JSON.stringify({ ...draft, fulfilment: 'pickup', attemptPending: true, scheduledFor: new Date(Date.now() - 3600000).toISOString() }))
      return { placementKey: draft.placementKey, before: performance.timeOrigin }
    })()`)
    assert.ok(saved.placementKey)
    await cdp.send('Page.reload')
    await waitFor(() => cdp.evaluate<boolean>(`performance.timeOrigin > ${saved.before}
      && JSON.parse(localStorage.getItem('tipami.cart.${slug}'))?.attemptPending === false`),
    15_000, { label: 'the missing receipt returns the buyer to the saved basket' })
    await click(cdp, '[data-testid="place-floating-view-cart"]')
    await click(cdp, { selector: `${checkout('cart')} .checkout-foot button`, text: 'Go to checkout' })
    await click(cdp, { selector: `${checkout('addons')} .checkout-foot button`, text: 'No thanks' })
    await click(cdp, { selector: `${checkout('checkout')} .segmented button > span`, text: 'Pickup' })
    const timing = `${checkout('checkout')} fieldset[aria-labelledby="order-timing-heading"]`
    await waitFor(() => cdp.evaluate<boolean>(`document.querySelector('${timing}')?.innerText.includes('That order time is unavailable')
      && document.querySelector('${timing}')?.innerText.includes('Choose a time')`),
    10_000, { label: 'a lapsed slot asks for a new choice' })
    assert.equal(await cdp.evaluate(`document.querySelectorAll('${timing} button[aria-pressed=true]').length`), 0)
    assert.equal(await cdp.evaluate(`document.querySelector('${checkout('checkout')} .checkout-foot button').disabled`), true)
    await click(cdp, { selector: `${timing} button.time-card .time-card-detail`, text: 'Standard' })
    await waitFor(() => cdp.evaluate<boolean>(`!document.querySelector('${checkout('checkout')} .checkout-foot button').disabled`),
      10_000, { label: 'a fresh quote enables review after choosing Standard' })
    await click(cdp, `${checkout('checkout')} .checkout-foot button`)
    await waitFor(() => cdp.evaluate(`document.querySelector('${checkout('review')}')?.textContent.includes(${JSON.stringify(dish)})`),
      15_000, { label: 'the buyer reviews the pickup and its item' })
    await waitFor(() => cdp.evaluate<boolean>(`document.activeElement === document.querySelector('${checkout('review')} h2')`),
      5_000, { label: 'keyboard focus moves to the review heading' })
    // The previous five-second deadline must never submit an unread review.
    await holdsFor(async () => await cdp.evaluate('window.pickupSubmissions') === 0, 5500, 'review waits for explicit confirmation')
    await click(cdp, { selector: `${checkout('review')} .checkout-foot button`, text: 'Confirm order' })
    const retry = '[data-checkout-recovery] button'
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${retry}')?.getClientRects().length)`), 20_000)
    const submitted = await cdp.evaluate<{ state: string, orderId: number, private: string }>('window.readSubmittedAttempt()')
    assert.equal(submitted.state, 'succeeded')
    assert.match(submitted.private, /private/)
    assert.match(submitted.private, /no-store/)
    await click(cdp, { selector: retry, text: 'Retry checkout' }, { timeoutMs: 20_000 })

    const receiptLink = '[data-order-receipt] a[href^="/track?"]'
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${receiptLink}'))`), 15_000, { label: 'checkout retry recovers the original buyer receipt' })
    const [first] = await cdp.evaluate<Array<{
      placementKey: string
      expectedTotalCents: number
      fulfilment: string
      status: number
      data: { orderId: number, trackingToken: string, pricing: { totalCents: number } }
    }>>('window.pickupAttempts')
    const retryLookup = await cdp.evaluate<Array<{ pathname: string, status: number, state?: string, orderId?: number }>>('window.pickupAttemptLookups')
    assert(first)
    assert.equal(await cdp.evaluate('window.pickupAttempts.length'), 1, 'Retry checks the submitted attempt instead of posting the order again')
    assert.equal(first.status, 201)
    assert.equal(first.placementKey, saved.placementKey)
    assert.equal(first.fulfilment, 'pickup')
    assert.equal(first.expectedTotalCents, first.data.pricing.totalCents)
    assert.deepEqual(retryLookup.at(-1), {
      pathname: '/api/checkout/attempts/' + encodeURIComponent(first.placementKey),
      status: 200,
      state: 'succeeded',
      orderId: first.data.orderId,
    })
    const { orderId, trackingToken } = first.data
    assert.equal(submitted.orderId, orderId, 'The original attempt was readable before the retry')
    const added = (await board()).active.filter(order => !before.has(order.id))
    assert.deepEqual(added.map(order => [order.id, order.status, order.awaitingPayment]), [[orderId, 'PENDING', false]])

    await click(cdp, receiptLink)
    await waitFor(() => cdp.evaluate(`new URLSearchParams(location.search).get('code') === ${JSON.stringify(trackingToken)}`), 15_000)
    const expectTracking = (heading: string) => waitFor(
      () => cdp.evaluate(`document.querySelector('main h1[aria-live=polite]')?.textContent.trim() === ${JSON.stringify(heading)}`),
      25_000, { label: `the same buyer receipt shows ${heading}` },
    )
    await expectTracking('Order received')
    await waitFor(() => cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-testid="tracking-quick-actions"] > a[href="#order-help"]') && document.querySelector('#order-help'))`),
      5_000, { label: 'the buyer can get help directly from the receipt' })
    await cdp.send('Page.navigate', { url: origin + '/' })
    await click(cdp, `a[href="/track?code=${trackingToken}&edit=items"]`, { timeoutMs: 20_000 })
    await click(cdp, `[data-order-change="items"] button[aria-label="Add ${dish}"]`, { timeoutMs: 20_000 })
    const changes = '[data-order-change="items"]'
    const pasta = 'Cacio e Pepe'
    const addPortion = '[data-order-change-item] button.storefront-cta'
    await click(cdp, `${changes} button[aria-label="Add ${pasta}"]`)
    await click(cdp, addPortion)
    const variant = `${changes} button[data-add-variant]`
    await waitFor(() => cdp.evaluate(`Array.from(document.querySelectorAll('${variant}')).some(button =>
      button.getClientRects().length && button.textContent.includes('Add another version') && button.textContent.includes('${pasta}'))`),
      5000, { label: 'The alternate configuration action names the dish' })
    await click(cdp, variant)
    await click(cdp, '[data-order-change-item] button[aria-pressed=false]')
    await click(cdp, '#order-change-note')
    await cdp.send('Input.insertText', { text: 'Extra pepper' })
    await click(cdp, addPortion)
    const keep = `${changes} button[aria-label="Remove ${pasta} · Large · Extra pepper"]`
    const discard = `${changes} button[aria-label="Remove ${pasta} · Regular"]`
    await waitFor(() => cdp.evaluate(`document.querySelector('${keep}')?.closest('li').innerText.includes('Extra pepper')`), 5000,
      { label: 'The second portion has its own instructions' })
    assert(await cdp.evaluate(`['${keep}', '${discard}'].every(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect()
      return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth
    })`))
    const pastaRow = await cdp.evaluate<string>(`document.querySelector('${variant}').closest('li').innerText`)
    assert(pastaRow.includes('Large') && pastaRow.includes('$24.00'), 'Menu controls show the price of the portion they repeat')
    await click(cdp, discard)
    await waitFor(() => cdp.evaluate(`!document.querySelector('${discard}') && !!document.querySelector('${keep}')`), 5000,
      { label: 'Removing the regular portion keeps the large one' })
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('[data-order-change-confirm]:not([disabled])'))`),
      10_000, { label: 'the updated quote is ready before confirmation' })
    const rows = await cdp.evaluate<string[][]>(`Array.from(document.querySelectorAll('.order-change-quote > div'), row =>
      [row.querySelector('dt').innerText, row.querySelector('dd').innerText])`)
    assert.deepEqual(rows.map(([label]) => label), ['Food and drink', 'Service fee', 'Tax', 'Added to your order', 'New total'])
    const cents = rows.map(([, value]) => Math.round(Number(value.replace('$', '')) * 100))
    assert.equal(cents[0] + cents[1] + cents[2], cents[3])
    assert.equal(first.data.pricing.totalCents + cents[3], cents[4])
    await click(cdp, '[data-order-change-confirm]:not([disabled])')
    await waitFor(() => cdp.evaluate(`document.querySelector('[data-order-change="done"]')?.innerText.includes("Your order was updated.")`),
      15_000, { label: 'the buyer adds bread and the chosen pasta to the same receipt' })
    await click(cdp, '[data-order-change="done"] button')
    const pending = (await board()).active.filter(order => !before.has(order.id))
    assert.deepEqual(pending.map(order => order.id), [orderId])
    assert.equal(pending[0]!.items.filter(item => item.name === dish).reduce((sum, item) => sum + item.quantity, 0), 2)

    const additions = pending[0]!.items.filter(item => item.name === pasta)
    assert.equal(additions.length, 1)
    assert.equal(additions[0]!.quantity, 1)
    assert.deepEqual(additions[0]!.modifiers, ['Portion: Large'])
    assert.equal(additions[0]!.notes, 'Extra pepper')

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
    await verifyReceiptReviews(cdp, trackingToken)
    console.log('A browser pickup survived a lost checkout response, reached the kitchen once, and tracked the same order through handoff. The receipt QR led to separate guest and verified buyer reviews.')
  }
  finally {
    await buyer.close()
  }

  const existing = new Set((await board()).active.map(order => order.id))
  await verifyGroupPickup(origin)
  const shared = (await board()).active.filter(order => !existing.has(order.id))
  assert.equal(shared.length, 1, 'The group sends one ticket to the kitchen')
  assert.equal(shared[0]!.items.filter(item => item.name === dish).reduce((sum, item) => sum + item.quantity, 0), 2,
    'The kitchen receives one dish from each diner')
  await verifyOwnerReport(kitchen)
}
finally {
  await merchant.close()
}

async function verifyReceiptReviews(buyer: Cdp, token: string) {
  await click(buyer, 'details:has(img[src$="/review-code"]) summary')
  await waitFor(() => buyer.evaluate(`document.querySelector('details[open] img[src$="/review-code"]')?.naturalWidth > 0`), 15_000)
  // Scan the loaded receipt at its displayed size, independently of the encoder.
  const image = await buyer.evaluate<{ width: number, height: number, pixels: number[] }>(`(() => {
    const img = document.querySelector('details[open] img[src$="/review-code"]')
    const canvas = document.createElement('canvas')
    const width = canvas.width = img.width
    const height = canvas.height = img.height
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(img, 0, 0, width, height)
    return { width, height, pixels: Array.from(ctx.getImageData(0, 0, width, height).data) }
  })()`)
  const code = jsQR(Uint8ClampedArray.from(image.pixels), image.width, image.height)
  assert(code, 'Receipt QR must scan at phone size')
  assert.equal(code.data, origin + '/places/' + slug + '#reviews')

  const guest = await launch(options)
  try {
    const reader = guest.cdp
    const publicBody = 'The bread was warm and the olive oil was fruity.'
    const buyerBody = 'My pickup was ready on time and both portions were fresh.'
    await reader.send('Page.navigate', { url: code.data })
    // Check before click() scrolls the target into view on our behalf.
    for (const [index, [language, label]] of [['en', 'Write a review'], ['de', 'Bewertung schreiben'], ['nl', 'Review schrijven'], ['en', 'Write a review']].entries()) {
      if (index > 0)
        await click(reader, `#lang-switch a[data-lang="${language}"]`)
      try {
        await waitFor(() => reader.evaluate(`(() => {
          const heading = document.querySelector('#reviews-heading')
          const action = document.querySelector('#reviews a[href="#write-review"]')
          if (!heading || !action || location.hash !== '#reviews' || document.documentElement?.lang !== '${language}' || action.innerText !== '${label}')
            return false
          return [heading, action].every(element => {
            const box = element.getBoundingClientRect()
            return box.top >= 0 && box.bottom <= innerHeight && box.right <= innerWidth && box.left >= 0
              && element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
          })
        })()`), 15_000, { label: `Receipt opens at the visible review action in ${language}` })
      }
      catch (error) {
        console.error('Receipt review layout', await reader.evaluate(`({
          language: document.documentElement.lang,
          reviewsAnchor: location.hash === '#reviews',
          viewport: [innerWidth, innerHeight],
          controls: ['#reviews-heading', '#reviews a[href="#write-review"]'].map(selector => {
            const node = document.querySelector(selector)
            if (!node) return null
            const box = node.getBoundingClientRect()
            const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
            return { selector, top: box.top, bottom: box.bottom, left: box.left, right: box.right, hit: hit?.tagName }
          }),
        })`))
        throw error
      }
    }
    await click(reader, '#reviews a[href="#write-review"]')
    await waitFor(() => reader.evaluate(`location.hash === '#write-review' && document.querySelector('#write-review').getBoundingClientRect().top < innerHeight`), 5000)
    assert.equal(await reader.evaluate(`Array.from(document.querySelectorAll('#write-review [role="group"] button'))
      .filter(button => button.offsetWidth >= 44 && button.offsetHeight >= 44).length`), 5)
    await click(reader, '#write-review [role="group"] button:nth-of-type(4)')
    assert.equal(await reader.evaluate(`document.querySelectorAll('#reviews a[href^="/rate?"]').length`), 0)
    await click(reader, '#review-body')
    await reader.send('Input.insertText', { text: publicBody })
    await click(reader, { selector: '#write-review button.storefront-cta', text: 'Post it' })
    await expectReview(reader, publicBody, false, '★★★★☆')

    await buyer.send('Page.navigate', { url: code.data })
    await click(buyer, `#reviews a[href="/rate?code=${encodeURIComponent(token)}"]`)
    await click(buyer, 'label.rate-star:nth-of-type(5)')
    await click(buyer, '#rate-body')
    await buyer.send('Input.insertText', { text: buyerBody })
    await click(buyer, '.rate-foot button[type=submit]:not([disabled])')
    await waitFor(() => buyer.evaluate(`!!document.querySelector('[data-rate-done]')?.offsetWidth`), 15_000)
    await reader.send('Page.reload')
    await expectReview(reader, buyerBody, true, '★★★★★')
    await expectReview(reader, publicBody, false, '★★★★☆')
  }
  finally {
    await guest.close()
  }
}

async function expectReview(reader: Cdp, body: string, verified: boolean, stars: string) {
  await waitFor(() => reader.evaluate(`(() => {
    const matches = Array.from(document.querySelectorAll('#reviews article')).filter(article => article.innerText.includes(${JSON.stringify(body)}))
    return matches.length === 1 && matches[0].innerText.includes(${JSON.stringify(stars)})
      && matches[0].innerText.includes('ordered through Tipami') === ${verified}
  })()`), 15_000, { label: verified ? 'verified pickup review' : 'public guest review' })
}

async function verifyOwnerReport(kitchen: Cdp) {
  await kitchen.send('Page.navigate', { url: origin + '/manage?business=' + slug })
  const cards = '#owner-dashboard .owner-kpi-card'
  await waitFor(() => kitchen.evaluate(`document.querySelectorAll('${cards}').length === 5`), 20_000,
    { label: 'the owner sees the report for the kitchen that received both tickets' })
  const report = await kitchen.evaluate<{ windowDays: number, orderCount: number, grossRevenueCents: number }>(`
    fetch('/api/merchant/${slug}/analytics?days=7').then(r => r.json()).then(body => body.data)`)
  assert.equal(report.windowDays, 7)
  assert(report.orderCount >= 2 && report.grossRevenueCents > 0)
  await click(kitchen, { selector: '#owner-dashboard button', text: '7 days' })
  await waitFor(() => kitchen.evaluate(`document.querySelector('${cards} .owner-kpi-label')?.innerText.includes('7 days')`), 10_000,
    { label: 'revenue belongs to the selected week' })
  const figures = await kitchen.evaluate<string[]>(`Array.from(document.querySelectorAll('${cards} .owner-kpi-val'), el => el.innerText)`)
  assert.equal(figures[0], '$' + (report.grossRevenueCents / 100).toFixed(2))
  assert.equal(figures[1], String(report.orderCount))
  assert(await kitchen.evaluate(`Array.from(document.querySelectorAll('${cards}')).every(card =>
    card.getBoundingClientRect().right <= innerWidth && card.scrollWidth <= card.clientWidth)`))

  // Delay a real report, then refuse the next request for the same period.
  await kitchen.evaluate(`(() => {
    const send = window.fetch.bind(window)
    let attempts = 0
    window.fetch = async (url, init) => {
      if (!String(url).endsWith('/api/merchant/${slug}/analytics?days=90'))
        return send(url, init)
      if (++attempts === 1) {
        const response = await send(url, init)
        await new Promise(resolve => { window.releaseReport = resolve })
        return response
      }
      if (attempts === 2)
        return new Response(null, { status: 503 })
      return send(url, init)
    }
    return true
  })()`)
  const choose = (days: number) => click(kitchen, { selector: '#owner-dashboard button', text: days + ' days' })
  const shows = (days: number) => kitchen.evaluate<boolean>(
    `document.querySelector('${cards} .owner-kpi-label')?.innerText.includes('${days} days') === true`)
  await choose(90)
  await waitFor(() => kitchen.evaluate('typeof window.releaseReport === "function"'), 10_000)
  assert.equal(await kitchen.evaluate(`document.querySelectorAll('${cards}').length`), 0)
  await choose(30)
  await waitFor(() => shows(30), 10_000)
  await kitchen.evaluate('window.releaseReport()')
  await holdsFor(() => shows(30), 500, 'the late report cannot replace the current selection')
  await choose(90)
  const retry = '#owner-dashboard [role="alert"] button'
  await waitFor(() => kitchen.evaluate(`Boolean(document.querySelector('${retry}'))`), 10_000)
  assert.equal(await kitchen.evaluate(`document.querySelectorAll('${cards}').length`), 0)
  await click(kitchen, retry)
  await waitFor(() => shows(90), 10_000, { label: 'retry loads the selected owner report' })
}
