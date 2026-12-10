import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { dashboardOrigin } from '../../config/dashboard'

const origin = new URL(Bun.argv[2] ?? dashboardOrigin).origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 1280, height: 900 } })
const { cdp } = browser
const review = 'section[aria-labelledby=marketplace-payment-review]'
const paymentReviewUrl = `${origin}/marketplace?section=paymentReview&orderId=123&locale=en`

try {
  await cdp.send('Page.navigate', { url: `${origin}/login` })
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector("form input[type=email]"))'), 15_000, { label: 'Operations sign-in form' })
  for (const [type, value] of [['email', DEMO_OPERATOR_EMAIL], ['password', DEMO_PASSWORD]] as const) {
    await click(cdp, { selector: `form input[type=${type}]` })
    await cdp.send('Input.insertText', { text: value })
  }
  await click(cdp, { selector: 'form button[type=submit]:not([disabled])', text: 'Sign in' })
  await waitFor(() => cdp.evaluate('location.pathname !== "/login"'), 15_000, { label: 'Demo operator signed in' })

  const support = await cdp.evaluate<{ status: number, hasQueue: boolean }>(`(async () => {
    const response = await fetch('/api/admin/issues?includeResolved=1', { cache: 'no-store' });
    const body = await response.json();
    return { status: response.status, hasQueue: Array.isArray(body.data) };
  })()`)
  assert.deepEqual(support, { status: 200, hasQueue: true }, 'The operator browser session opens the real Order Support API')

  // Fail once, then hold the retry. All other requests use the live dashboard.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const lookup = window.paymentReviewFixture = { calls: 0, aborted: 0 };
      window.fetch = (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (url.pathname !== '/api/admin/cancellation-payments/by-order/123')
          return request(resource, options);
        lookup.calls += 1;
        if (lookup.calls === 1)
          return Promise.resolve(Response.json({ message: 'Unavailable' }, { status: 503 }));
        return new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () => {
            lookup.aborted += 1;
            reject(options.signal.reason);
          }, { once: true });
        });
      };
    })()`,
  })
  await cdp.send('Page.navigate', { url: paymentReviewUrl })
  const dashboardEntry = () => cdp.evaluate<'onboarding' | 'review' | null>(`(() => {
    if (location.pathname === '/onboarding' && document.querySelector('[data-dashboard-onboarding]'))
      return 'onboarding';
    const query = new URLSearchParams(location.search);
    if (location.pathname !== '/marketplace' || query.get('section') !== 'paymentReview' || query.get('orderId') !== '123')
      return null;
    const preference = JSON.parse(localStorage.getItem('stacks-dashboard-onboarding') ?? 'null');
    return preference?.completedAt || preference?.skippedAt ? 'review' : null;
  })()`)
  if (await waitFor(dashboardEntry, 20_000, { label: 'Dashboard onboarding or Payment Review' }) === 'onboarding') {
    await click(cdp, { selector: '[data-dashboard-onboarding] button', text: 'Skip' })
    await waitFor(async () => await dashboardEntry() === 'review', 20_000, { label: 'Onboarding returns to the Payment Review deep link' })
  }
  await waitFor(() => cdp.evaluate(`
    window.paymentReviewFixture?.calls > 0 &&
      Array.from(document.querySelectorAll('#marketplace-cancellation-result p')).some(
        line => line.getClientRects().length && line.textContent.includes('could not be loaded')
      )
  `), 20_000, { label: 'Payment Review displays an unavailable lookup' })
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.calls'), 1, 'The deep link looks up the order once')

  await click(cdp, { selector: `${review} button`, text: 'Refresh' })
  await waitFor(() => cdp.evaluate('window.paymentReviewFixture.calls === 2'), 10_000, { label: 'Refresh retries the unavailable lookup' })
  await click(cdp, { selector: `${review} form button`, text: 'Clear search' })
  await waitFor(() => cdp.evaluate(`
    window.paymentReviewFixture.aborted === 1 &&
      !new URLSearchParams(location.search).has('orderId') &&
      document.querySelector('#marketplace-cancellation-order')?.value === '' &&
      !document.querySelector('#marketplace-cancellation-result')?.getClientRects().length
  `), 10_000, { label: 'Clear search cancels and clears the pending lookup' })
  console.log('Marketplace Payment Review retried and canceled a failed order lookup.')
}
catch (error) {
  const state = await cdp.evaluate(`({
      lookup: window.paymentReviewFixture ?? null,
      path: location.pathname,
      reviewVisible: Boolean(document.querySelector('${review}')?.getClientRects().length),
      orderInUrl: new URLSearchParams(location.search).has('orderId'),
      inputEmpty: document.querySelector('#marketplace-cancellation-order')?.value === '',
      resultVisible: Boolean(document.querySelector('#marketplace-cancellation-result')?.getClientRects().length),
  })`).catch(() => null)
  console.error('Payment Review state on failure', JSON.stringify(state))
  throw error
}
finally {
  await browser.close()
}
