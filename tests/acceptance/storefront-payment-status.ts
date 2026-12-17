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
