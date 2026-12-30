import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2]!).origin
assert.equal(new URL(origin).hostname, '127.0.0.1')
// A settled page opens the native return link. Give each buyer an independent browser.
for (const [prefix, outcome, mandate, action, message, retry] of [
  ['', 'declined', 'mandate was received', 'Check payment', 'could not be collected'],
  ['', 'settled', 'mandate was received', 'Check payment', 'Paid, in test mode', 'Try again'],
  ['/de', 'declined', 'SEPA-Lastschriftmandat', 'Zahlung prüfen', 'nicht eingezogen', 'Erneut versuchen'],
  ['/nl', 'settled', 'SEPA-incassomandaat', 'Betaling controleren', 'Betaald, in testmodus', 'Opnieuw proberen'],
] as const) {
  const browser = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true } })
  const { cdp } = browser
  const check = '[data-check-payment]'

  try {
    // The seeded demo has no Stripe keys. Exercise the real native browser page
    // with a grant-scoped setup response and record every payment API request.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const request = window.fetch.bind(window)
        window.paymentCalls = []
        window.Stripe = () => ({
          elements: () => ({ create: () => ({
            mount() {}, destroy() {},
            on(event, handler) { if (event === 'ready') queueMicrotask(handler) },
          }) }),
          confirmPayment() { window.paymentCalls.push(['unexpected payment']) },
        })
        window.fetch = async (resource, options) => {
          const path = new URL(resource instanceof Request ? resource.url : resource, location.href).pathname
          if (!path.startsWith('/api/payment/')) return request(resource, options)
          const token = JSON.parse(options.body).token
          window.paymentCalls.push([path, token])
          if (window.paymentCalls.length === 1 && ${Boolean(retry)})
            return Response.json({ data: { configured: false, paid: 'false' } })
          const state = window.paymentCalls.length === ${retry ? 2 : 1}
            ? { processing: true, sepaDebit: true }
            : location.search.includes('declined') ? { configured: true, clientSecret: 'pi_retry_secret_fixture', bankFailed: true } : { paid: true }
          return Response.json({ data: { configured: false, publishableKey: '', ...state } })
        }
      })()`,
    })
    const token = outcome + '.' + 'a'.repeat(43)
    await cdp.send('Page.navigate', { url: origin + prefix + '/payment/native?' + outcome + '#' + token })
    const lookup = ['/api/payment/native/intent', token]
    if (retry) {
      const retryButton = '[data-payment-order] [role="alert"] + button'
      await waitFor(() => cdp.evaluate(`document.querySelector('${retryButton}')?.innerText.trim() === '${retry}'`), 5000)
      assert.equal(await cdp.evaluate(`document.body.innerText.includes('${message}')`), false)
      assert.deepEqual(await cdp.evaluate('window.paymentCalls'), [lookup])
      await click(cdp, retryButton)
    }
    await waitFor(() => cdp.evaluate(`document.body?.innerText.includes('${mandate}')`), 12_000)
    assert.equal(await cdp.evaluate(`document.querySelector('${check}')?.innerText.trim()`), action)
    await click(cdp, check)
    await waitFor(() => cdp.evaluate(`document.body?.innerText.includes('${message}')`), 5000)
    assert.equal(await cdp.evaluate(`!!document.querySelector('${check}')?.offsetWidth`), false)
    assert.equal(await cdp.evaluate('document.documentElement.scrollWidth'), 320)
    if (outcome === 'declined')
      await waitFor(() => cdp.evaluate("!!document.querySelector('[data-payment-order] button.storefront-cta:enabled')?.offsetWidth"), 5000)
    console.log(prefix || '/en', outcome, 'verified at 320px')
    assert.deepEqual(await cdp.evaluate('window.paymentCalls'), retry ? [lookup, lookup, lookup] : [lookup, lookup])
  }
  finally {
    await browser.close()
  }
}

// Exercise the web Orders drawer with a lost response on either side of
// confirmation. Only the original payment may be checked again.
for (const lost of ['stripe', 'tipami']) {
  const browser = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true } })
  const { cdp } = browser
  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const request = window.fetch.bind(window)
        const transactionId = 'pi_browserfixture'
        window.paymentCalls = []
        window.Stripe = () => ({
          elements: () => ({ create: () => ({
            mount() {}, destroy() {},
            on(event, handler) { if (event === 'ready') queueMicrotask(handler) },
          }) }),
          confirmPayment() {
            window.paymentCalls.push('submit')
            if ('${lost}' === 'stripe') throw new TypeError('Lost Stripe response')
            return { paymentIntent: { id: transactionId } }
          },
        })
        window.fetch = async (resource, options) => {
          const url = new URL(resource instanceof Request ? resource.url : resource, location.href)
          const path = url.pathname
          if (path === '/api/orders/mine') {
            const order = {
              id: 42, businessName: 'Nonna Pia', businessSlug: 'nonna-pia', items: ['Bread and Oil'],
              totalCents: 859, currency: 'usd', status: 'PENDING', orderType: 'PICKUP', canPay: true,
              placedAt: new Date().toISOString(), timeZone: 'America/Los_Angeles',
            }
            return Response.json({
              data: [order],
              ...(url.searchParams.get('orderId') === '42' ? { returningOrder: order } : {}),
            })
          }
          if (!path.startsWith('/api/payment/')) return request(resource, options)
          if (path === '/api/payment/42/intent') {
            window.paymentCalls.push('setup')
            return Response.json({ data: {
              configured: true, transactionId, clientSecret: transactionId + '_secret_fixture', publishableKey: 'pk_test_fixture',
            } })
          }
          window.paymentCalls.push([path, JSON.parse(options.body)])
          if ('${lost}' === 'tipami' && window.paymentCalls.length === 3) throw new TypeError('Lost Tipami response')
          return Response.json({ data: { ok: true } })
        }
      })()`,
    })
    await cdp.send('Page.navigate', { url: origin + '/orders?pay=42' })
    const panel = '[data-order-payment] [data-payment-order="42"]'
    await click(cdp, panel + ' button.storefront-cta:enabled')
    await waitFor(() => cdp.evaluate(`document.querySelector('${panel}')?.innerText.includes('Paid, in test mode')`), 10_000)
    const check = ['/api/payment/confirm', { orderId: 42, transactionId: 'pi_browserfixture' }]
    assert.deepEqual(await cdp.evaluate('window.paymentCalls'), ['setup', 'submit', check, ...(lost === 'tipami' ? [check] : [])])
    assert.equal(await cdp.evaluate('document.documentElement.scrollWidth'), 320)
    console.log('Orders verified one card submission after a lost', lost, 'response')
  }
  finally {
    await browser.close()
  }
}

// A stalled confirmation must release the buyer without repeating Stripe.js.
// Keep the transport pending until the application's own deadline expires.
{
  const browser = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true } })
  const { cdp } = browser
  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const request = window.fetch.bind(window)
        const transactionId = 'pi_stalledfixture'
        window.paymentCalls = []
        window.Stripe = () => ({
          elements: () => ({ create: () => ({
            mount() {}, destroy() {},
            on(event, handler) { if (event === 'ready') queueMicrotask(handler) },
          }) }),
          confirmPayment() {
            window.paymentCalls.push('submit')
            return { paymentIntent: { id: transactionId } }
          },
        })
        window.fetch = async (resource, options) => {
          const path = new URL(resource instanceof Request ? resource.url : resource, location.href).pathname
          if (!path.startsWith('/api/payment/')) return request(resource, options)
          window.paymentCalls.push([path, JSON.parse(options.body)])
          if (path === '/api/payment/native/confirm') {
            return new Promise((resolve, reject) => {
              options.signal?.addEventListener('abort', () => {
                window.paymentCalls.push(options.signal.reason.name)
                reject(options.signal.reason)
              }, { once: true })
            })
          }
          const state = window.paymentCalls.length === 1
            ? { configured: true, clientSecret: transactionId + '_secret_fixture', publishableKey: 'pk_test_fixture' }
            : { configured: false, paid: true, publishableKey: '' }
          return Response.json({ data: { ...state, amountCents: 1103, currency: 'eur' } })
        }
      })()`,
    })
    const token = 'stalled.' + 'a'.repeat(43)
    await cdp.send('Page.navigate', { url: origin + '/payment/native#' + token })
    await click(cdp, '[data-payment-order] button.storefront-cta:enabled')
    await waitFor(() => cdp.evaluate("document.body.innerText.includes('Paid, in test mode')"), 25_000, { label: 'Verified the original payment after a stalled confirmation' })
    assert.deepEqual(await cdp.evaluate('window.paymentCalls'), [
      ['/api/payment/native/intent', { token }],
      'submit',
      ['/api/payment/native/confirm', { token, transactionId: 'pi_stalledfixture' }],
      'TimeoutError',
      ['/api/payment/native/intent', { token, confirmationStatus: 'transport' }],
    ])
  }
  finally {
    await browser.close()
  }
}

// A stalled Stripe script and a silent Payment Element must each leave the
// original order retryable. A late ready event cannot enable the next form.
{
  const browser = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true } })
  const { cdp } = browser
  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const request = window.fetch.bind(window)
        const append = document.head?.append ?? Element.prototype.append
        const fixture = window.setupFixture = { scripts: [], elements: [], calls: [] }
        HTMLHeadElement.prototype.append = function (...nodes) {
          const script = nodes[0]
          if (script?.src !== 'https://js.stripe.com/v3/') return append.apply(this, nodes)
          script.type = 'application/json'
          append.apply(this, nodes)
          fixture.scripts.push(script)
          if (fixture.scripts.length === 1) return
          window.Stripe = () => ({
            elements: () => ({ create() {
              const element = {
                on(event, handler) { this[event] = handler },
                mount() {},
                destroy() { this.destroyed = true },
              }
              fixture.elements.push(element)
              return element
            } }),
            confirmPayment() { fixture.calls.push('unexpected submission') },
          })
          script.dispatchEvent(new Event('load'))
        }
        window.fetch = async (resource, options) => {
          const path = new URL(resource instanceof Request ? resource.url : resource, location.href).pathname
          if (!path.startsWith('/api/payment/')) return request(resource, options)
          fixture.calls.push([path, JSON.parse(options.body)])
          return Response.json({ data: { configured: true, clientSecret: 'pi_setup_secret_fixture',
            publishableKey: 'pk_test_fixture', amountCents: 1103, currency: 'eur' } })
        }
      })()`,
    })
    const token = 'setup.' + 'b'.repeat(43)
    const retryButton = '[data-payment-order] [role="alert"] + button'
    const payButton = '[data-payment-order] button.storefront-cta'
    await cdp.send('Page.navigate', { url: origin + '/payment/native#' + token })
    for (const stage of ['script', 'element']) {
      await waitFor(() => cdp.evaluate(`document.querySelector('${retryButton}')?.getClientRects().length`), 25_000, { label: 'Retry after stalled Stripe ' + stage })
      assert.ok(await cdp.evaluate(`document.body.innerText.includes('The payment form could not load')`))
      assert.ok(await cdp.evaluate(`document.querySelector('${payButton}').disabled`))
      assert.ok(await cdp.evaluate('document.documentElement.scrollWidth <= innerWidth'))
      await click(cdp, retryButton)
      await waitFor(() => cdp.evaluate(`window.setupFixture.elements.length === ${stage === 'script' ? 1 : 2}`), 5000)
    }
    assert.equal(await cdp.evaluate('window.setupFixture.scripts[0].isConnected'), false)
    assert.equal(await cdp.evaluate('window.setupFixture.elements[0].destroyed'), true)
    await cdp.evaluate('window.setupFixture.elements[0].ready()')
    assert.ok(await cdp.evaluate(`document.querySelector('${payButton}').disabled`))
    await cdp.evaluate('window.setupFixture.elements[1].ready()')
    await waitFor(() => cdp.evaluate(`!document.querySelector('${payButton}').disabled`), 5000)
    const lookup = ['/api/payment/native/intent', { token }]
    assert.deepEqual(await cdp.evaluate('window.setupFixture.calls'), [lookup, lookup, lookup])
  }
  finally {
    await browser.close()
  }
}
