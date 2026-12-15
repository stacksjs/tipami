import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

// Exercise the first keystrokes before the parent login component initializes.
// Only split the real seeded dashboard response. All assets, requests and
// session cookies still come from the dashboard under test.
const dashboard = new URL(Bun.argv[2])
assert(dashboard.protocol === 'http:' && dashboard.hostname === '127.0.0.1')
const next = '/marketplace?section=paymentReview&orderId=123&locale=en'
const resume = Promise.withResolvers<void>()
const submissions: number[] = []
let streaming = false
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 30,
  async fetch(request) {
    const url = new URL(request.url)
    const target = new URL(dashboard.origin)
    target.pathname = url.pathname
    target.search = url.search
    const headers = new Headers(request.headers)
    headers.delete('host')
    headers.set('accept-encoding', 'identity')
    const response = await fetch(target, { method: request.method, headers, body: request.body, redirect: 'manual' })
    if (url.pathname !== '/login')
      return response
    if (request.method === 'POST') {
      submissions.push(response.status)
      return response
    }
    if (streaming || request.method !== 'GET')
      return response

    const html = await response.text()
    const end = html.indexOf('</form>', html.indexOf('type="email"'))
    assert(end > 0 && html.indexOf('data-stx-owner="stx_login_') > end, 'Login form precedes parent initialization')
    const split = end + '</form>'.length
    const encoder = new TextEncoder()
    const out = new Headers(response.headers)
    out.delete('content-length')
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(html.slice(0, split)))
        streaming = true
        await resume.promise
        controller.enqueue(encoder.encode(html.slice(split)))
        controller.close()
      },
    }), { status: response.status, headers: out })
  },
})

const browser = await launch({ shared: false, headless: true, viewport: { width: 320, height: 700, mobile: true } })
const { cdp } = browser
try {
  const login = new URL('/login', server.url)
  login.searchParams.set('next', next)
  await cdp.send('Page.navigate', { url: login.href })
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector("form input[type=email]"))'), 15_000, { label: 'Streamed login form' })
  assert(streaming)
  const field = () => cdp.evaluate(`(() => {
    const email = document.querySelector('form input[type=email]')
    return { focused: email === document.activeElement, populated: Boolean(email?.value), loading: document.readyState === 'loading' }
  })()`)
  await click(cdp, { selector: 'form input[type=email]' })
  await cdp.send('Input.insertText', { text: DEMO_OPERATOR_EMAIL })
  assert.deepEqual(await field(), { focused: true, populated: true, loading: true })
  resume.resolve()
  await waitFor(() => cdp.evaluate('document.readyState === "complete"'), 15_000, { label: 'Dashboard bindings loaded' })
  assert.deepEqual(await field(), { focused: true, populated: true, loading: false })
  await click(cdp, { selector: 'form input[type=password]' })
  await cdp.send('Input.insertText', { text: DEMO_PASSWORD })
  await click(cdp, { selector: 'form button[type=submit]:not([disabled])' })
  const requestedReview = `location.origin === ${JSON.stringify(server.url.origin)}
    && location.pathname === '/marketplace'
    && new URLSearchParams(location.search).get('section') === 'paymentReview'
    && new URLSearchParams(location.search).get('orderId') === '123'`
  const destination = () => cdp.evaluate(`location.pathname === '/onboarding' && document.querySelector('[data-dashboard-onboarding]')
    ? 'onboarding' : ${requestedReview} ? 'review' : null`)
  if (await waitFor(destination, 20_000, { label: 'Sign-in return destination' }) === 'onboarding')
    await click(cdp, { selector: '[data-dashboard-onboarding] button', text: 'Skip' })
  await waitFor(() => cdp.evaluate(`${requestedReview}
    && Boolean(document.querySelector('section[aria-labelledby=marketplace-payment-review]')?.getClientRects().length)`),
    20_000, { label: 'Visible Payment Review for the requested order' })
  assert.deepEqual(submissions, [200])
  console.log('At 320px the first email survived hydration and one login opened Payment Review for the requested order.')
}
catch (error) {
  console.error({ submissions, page: await cdp.evaluate(`({
    login: location.pathname === '/login',
    marketplace: location.pathname === '/marketplace',
    paymentReview: new URLSearchParams(location.search).get('section') === 'paymentReview',
    selectedOrder: new URLSearchParams(location.search).get('orderId') === '123',
    validationError: Boolean(document.querySelector('[role=alert]')?.textContent.trim()),
    sameOrigin: location.origin === ${JSON.stringify(server.url.origin)}
  })`).catch(() => null) })
  throw error
}
finally {
  resume.resolve()
  server.stop(true)
  await browser.close()
}
