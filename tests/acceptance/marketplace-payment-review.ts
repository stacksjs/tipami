import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { dashboardOrigin } from '../../config/dashboard'

const origin = new URL(Bun.argv[2] ?? dashboardOrigin).origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 1280, height: 900 } })
const { cdp } = browser
const review = 'section[aria-labelledby=marketplace-payment-review]'
const orderSupport = 'section[aria-labelledby=marketplace-order-support]'
const orderSupportPath = '/marketplace?section=orderSupport&locale=de&orderId=123'
const paymentReviewUrl = `${origin}/marketplace?section=paymentReview&orderId=123&locale=en`
const marketplaceLinks = ['/models/surplus-bag', '/models/partner-inquiry', '/models/merchant-referral']
const marketplaceLabels = {
  en: ['Rescue bags', 'Partner inquiries', 'Merchant referrals'],
  de: ['Retter-Tüten', 'Partneranfragen', 'Händlerempfehlungen'],
  nl: ['Reddingspakketten', 'Partneraanvragen', 'Aanbevelingen van ondernemers'],
}

async function signIn() {
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector("form input[type=email]"))'), 15_000, { label: 'Operations sign-in form' })
  for (const [type, value] of [['email', DEMO_OPERATOR_EMAIL], ['password', DEMO_PASSWORD]] as const) {
    await click(cdp, { selector: `form input[type=${type}]` })
    await cdp.send('Input.insertText', { text: value })
  }
  await click(cdp, { selector: 'form button[type=submit]:not([disabled])' })
  await waitFor(() => cdp.evaluate('location.pathname !== "/login"'), 15_000, { label: 'Demo operator signed in' })
}

try {
  await cdp.send('Page.navigate', { url: `${origin}/login` })
  await signIn()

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
        if (window.expiredMarketplaceSession && url.pathname === '/api/admin/issues') {
          const headers = new Headers(options?.headers);
          headers.delete('Authorization');
          return request(resource, { ...options, headers, credentials: 'omit' });
        }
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

  await cdp.send('Page.navigate', { url: `${origin}${orderSupportPath}` })
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${orderSupport}')?.getClientRects().length)`), 20_000, { label: 'Order Support opened for the selected order' })
  const supportStyles = await cdp.evaluate(`(() => {
    const queue = document.querySelector('${orderSupport}');
    const field = document.querySelector('#marketplace-support-order');
    return { radius: getComputedStyle(queue).borderTopLeftRadius, fieldHeight: getComputedStyle(field).minHeight };
  })()`)
  assert.deepEqual(supportStyles, { radius: '16px', fieldHeight: '44px' }, 'Marketplace applies its queue and input styles')
  await cdp.evaluate('window.expiredMarketplaceSession = true')
  await click(cdp, { selector: `${orderSupport} button`, text: 'Aktualisieren' })
  const signInLink = 'div[role=alert] a'
  const href = await waitFor(() => cdp.evaluate<string | null>(`document.querySelector('${signInLink}')?.getAttribute('href') ?? null`), 15_000, { label: 'Order Support offers sign-in after a real unauthenticated API response' })
  const signInUrl = new URL(href, origin)
  assert.equal(signInUrl.pathname, '/login')
  assert.equal(signInUrl.searchParams.get('next'), orderSupportPath)
  await cdp.send('Network.clearBrowserCookies', {})
  await click(cdp, { selector: signInLink })
  await signIn()
  await waitFor(() => cdp.evaluate(`(() => {
    const query = new URLSearchParams(location.search);
    const queue = document.querySelector('${orderSupport}');
    return location.pathname === '/marketplace' && query.get('section') === 'orderSupport'
      && query.get('orderId') === '123' && queue?.getClientRects().length > 0
      && queue.closest('[lang]')?.lang === 'de';
  })()`), 20_000, { label: 'Signing in returns to the selected order, queue, and language' })
  console.log('Marketplace Order Support restored the selected order after signing back in.')

  for (const [locale, labels] of Object.entries(marketplaceLabels)) {
    await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=orderSupport&locale=${locale}` })
    const actualLabels = await waitFor(() => cdp.evaluate<string[] | null>(`(() => {
      const queue = document.querySelector('${orderSupport}');
      if (queue?.closest('[lang]')?.lang !== ${JSON.stringify(locale)})
        return null;
      const anchors = Array.from(document.querySelectorAll('a[href]')).filter(link => link.getClientRects().length);
      const labels = ${JSON.stringify(marketplaceLinks)}.map(path => anchors.find(link => new URL(link.href).pathname === path)?.textContent.trim());
      return labels.includes(undefined) ? null : labels;
    })()`), 20_000, { label: `Marketplace sidebar for ${locale}` })
    assert.deepEqual(actualLabels, labels, `Marketplace labels in ${locale}`)
  }
  console.log('Marketplace sidebar labels match the operator’s English, German, or Dutch locale.')

  for (const scheme of ['light', 'dark']) {
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] })
    const contrast = await waitFor(() => cdp.evaluate<{ language: number, queue: number, queueSelection: number } | null>(`(() => {
      if (document.documentElement.classList.contains('dark') !== ${scheme === 'dark'}) return null;
      const language = document.querySelector('.marketplace-language[aria-current=true]');
      const queue = document.querySelector('.marketplace-tab[aria-pressed=true]');
      const otherQueue = document.querySelector('.marketplace-tab:not([aria-pressed=true])');
      if ([language, queue, otherQueue].some(element => !element?.getClientRects().length || element.getAnimations().some(animation => animation.playState === 'running')))
        return null;

      // Normalize modern CSS color functions to sRGB before measuring contrast.
      const context = new OffscreenCanvas(1, 1).getContext('2d');
      function luminance(color) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const channels = Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3), byte => byte / 255);
        const [red, green, blue] = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      }
      function contrast(left, right) {
        return (Math.max(left, right) + 0.05) / (Math.min(left, right) + 0.05);
      }
      const languageStyle = getComputedStyle(language);
      const queueStyle = getComputedStyle(queue);
      const queueBackground = luminance(queueStyle.backgroundColor);
      return {
        language: contrast(luminance(languageStyle.color), luminance(languageStyle.backgroundColor)),
        queue: contrast(luminance(queueStyle.color), queueBackground),
        queueSelection: contrast(luminance(getComputedStyle(otherQueue).backgroundColor), queueBackground),
      };
    })()`), 10_000, { label: `${scheme} Marketplace language and queue selection` })
    assert.ok(contrast.language >= 4.5, `Selected language text contrast in ${scheme} mode is ${contrast.language.toFixed(2)}:1`)
    assert.ok(contrast.queue >= 4.5, `Selected queue text contrast in ${scheme} mode is ${contrast.queue.toFixed(2)}:1`)
    assert.ok(contrast.queueSelection >= 3, `Selected queue background contrast in ${scheme} mode is ${contrast.queueSelection.toFixed(2)}:1`)
  }
  console.log('Marketplace language and queue selections are readable in light and dark mode.')
}
catch (error) {
  const state = await cdp.evaluate(`({
      lookup: window.paymentReviewFixture ?? null,
      path: location.pathname,
      section: new URLSearchParams(location.search).get('section'),
      locale: new URLSearchParams(location.search).get('locale'),
      supportLanguage: document.querySelector('${orderSupport}')?.closest('[lang]')?.lang,
      marketplaceLinks: Array.from(document.querySelectorAll('a[href]')).filter(link => ${JSON.stringify(marketplaceLinks)}.includes(new URL(link.href).pathname)).map(link => [link.textContent.trim(), link.getClientRects().length]),
      supportVisible: Boolean(document.querySelector('${orderSupport}')?.getClientRects().length),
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
