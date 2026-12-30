import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { dashboardOrigin } from '../../config/dashboard'
import { verifyMarketplaceBalances } from './support/marketplace-balances'
import { verifyMarketplaceCoverage } from './support/marketplace-coverage'
import { verifyMarketplaceListings } from './support/marketplace-listings'
import { verifyMarketplaceOverview } from './marketplace-overview'

const origin = new URL(Bun.argv[2] ?? dashboardOrigin).origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 700, mobile: true } })
const { cdp } = browser
const review = 'section[aria-labelledby=marketplace-payment-review]'
const orderSupport = 'section[aria-labelledby=marketplace-order-support]'
const orderSupportPath = '/marketplace?section=orderSupport&locale=de&orderId=123'
const paymentReviewUrl = `${origin}/marketplace?section=paymentReview&orderId=123&locale=en&panel=destination`
// Sidebar entries the demo operator works. The generic model pages are an
// administrator's alone (config/dashboard.ts), so the demo operator never sees them.
const marketplaceLinks = ['/marketplace?section=deliveryIssues', '/marketplace?section=coverage', '/marketplace?section=listings']
const adminOnlyLinks = [
  '/models/order', '/models/courier', '/models/delivery-route', '/models/surplus-bag',
  '/models/partner-inquiry', '/models/merchant-referral', '/models/marketplace-setting',
]
const marketplaceLabels = {
  en: ['Delivery issues', 'Courier coverage', 'Business listings'],
  de: ['Lieferprobleme', 'Kurierabdeckung', 'Unternehmenseinträge'],
  nl: ['Bezorgproblemen', 'Koeriersdekking', 'Bedrijfsvermeldingen'],
}
// Whether a sidebar link goes to a path, ignoring query parameters the path does not name.
const linksTo = `(link, path) => {
  const href = new URL(link.href), wanted = new URL(path, location.origin);
  return href.pathname === wanted.pathname && [...wanted.searchParams].every(([key, value]) => href.searchParams.get(key) === value);
}`

// CDP acknowledges a resize before the responsive sidebar finishes moving.
// Let Chrome commit the new layout before aiming at any payment controls.
async function resizeViewport(width: number, height: number, mobile: boolean) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
  await waitFor(() => cdp.evaluate(`innerWidth === ${width} && innerHeight === ${height}`), 5000)
  await cdp.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
  await cdp.evaluate(`Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished)).then(() => true)`)
}

interface SignInTraceStep {
  step: string
  readyState: string
  focusedField: string | null
  emailPopulated: boolean
  passwordPopulated: boolean
  emailModelBound: boolean
  emailParentBound: boolean
}

interface LoginRequest {
  sameOrigin: boolean
  status?: number
  html?: boolean
  completed?: boolean
  transportError?: string
}

const signIns = new Map<string, LoginRequest>()
const loginDocuments = new Map<string, LoginRequest>()
const signInTrace: SignInTraceStep[] = []

async function toggleSearch() {
  for (const type of ['keyDown', 'keyUp'])
    await cdp.send('Input.dispatchKeyEvent', { type, key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 })
}

async function verifyQueueSearch(label: string) {
  await toggleSearch()
  await waitFor(() => cdp.evaluate('document.activeElement?.matches("[data-dashboard-global-search-input]") && !document.activeElement.value'),
    5000, { label: `Command palette focuses a fresh search for ${label}` })
  await cdp.send('Input.insertText', { text: label })
  await waitFor(() => cdp.evaluate(`(() => {
    const id = document.activeElement?.getAttribute('aria-activedescendant');
    const option = id && document.getElementById(id);
    return option?.getAttribute('aria-selected') === 'true' && option.textContent.includes(${JSON.stringify(label)});
  })()`), 5000, { label: `Spotlight selects ${label}` })
  await toggleSearch()
  await waitFor(() => cdp.evaluate('!document.querySelector("[data-dashboard-global-search-input]")?.checkVisibility({ visibilityProperty: true, opacityProperty: true })'),
    5000, { label: 'Command palette closes on the second shortcut' })
}

async function recordSignInStep(step: string) {
  const snapshot = await cdp.evaluate<SignInTraceStep>(`(() => {
    const email = document.querySelector('form input[type=email]');
    const password = document.querySelector('form input[type=password]');
    const wrapper = email?.closest('[data-stx-scope]');
    const active = document.activeElement;
    const focusedField = active === email
      ? 'email'
      : active === password
        ? 'password'
        : active?.tagName ?? null;
    return {
      step: ${JSON.stringify(step)},
      readyState: document.readyState,
      focusedField,
      emailPopulated: Boolean(email?.value),
      passwordPopulated: Boolean(password?.value),
      emailModelBound: Boolean(email?.__stx_model_bound),
      emailParentBound: Boolean(wrapper?.__stx_parent_scope),
    };
  })()`)
  signInTrace.push(snapshot)
}

async function signIn() {
  signInTrace.length = 0
  await waitFor(() => cdp.evaluate('Boolean(document.querySelector("form input[type=email]"))'), 15_000, { label: 'Operations sign-in form' })
  await recordSignInStep('form-visible')
  for (const [type, value] of [['email', DEMO_OPERATOR_EMAIL], ['password', DEMO_PASSWORD]] as const) {
    await click(cdp, { selector: `form input[type=${type}]` })
    await recordSignInStep(`${type}-focused`)
    await cdp.send('Input.insertText', { text: value })
    await recordSignInStep(`${type}-entered`)
  }
  await recordSignInStep('before-submit')
  await click(cdp, { selector: 'form button[type=submit]:not([disabled])' })
  await waitFor(() => cdp.evaluate('location.pathname !== "/login"'), 15_000, { label: 'Demo operator signed in' })
}

try {
  await cdp.send('Network.enable')
  cdp.on('Network.requestWillBeSent', ({ requestId, request, type }) => {
    const url = new URL(request.url)
    if (type === 'Document' && request.method === 'GET' && url.pathname === '/login')
      loginDocuments.set(requestId, { sameOrigin: url.origin === origin })
    if (request.method === 'POST' && url.pathname === '/login')
      signIns.set(requestId, { sameOrigin: url.origin === origin })
  })
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    const attempt = signIns.get(requestId) ?? loginDocuments.get(requestId)
    if (attempt) {
      attempt.status = response.status
      attempt.html = response.mimeType === 'text/html'
    }
  })
  cdp.on('Network.loadingFinished', ({ requestId }) => {
    const document = loginDocuments.get(requestId)
    if (document)
      document.completed = true
  })
  cdp.on('Network.loadingFailed', ({ requestId, errorText }) => {
    const attempt = signIns.get(requestId) ?? loginDocuments.get(requestId)
    if (attempt)
      attempt.transportError = /^net::ERR_[A-Z0-9_]+$/.test(errorText) ? errorText : 'unknown'
  })
  // Inject isolated payment failures while other requests use the live dashboard.
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const lookup = window.paymentReviewFixture = { calls: 0, aborted: 0, destinationReads: 0, walletReads: 0, walletWrites: 0, refundWrites: 0, balanceReads: 0, evidenceReads: 0, evidenceAborted: 0 };
      window.fetch = (resource, options) => {
        const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (window.expiredMarketplaceSession && ['/api/admin/issues', '/api/admin/destination-settlements'].includes(url.pathname)) {
          const headers = new Headers(options?.headers);
          headers.delete('Authorization');
          return request(resource, { ...options, headers, credentials: 'omit' });
        }
        const deniedLookup = lookup.accessFailure === 'lookup' && url.pathname === '/api/admin/cancellation-payments/by-order/4321';
        const evidencePath = url.pathname === '/api/admin/cancellation-payments/321/refund-evidence';
        const deniedEvidence = lookup.accessFailure === 'evidence' && evidencePath;
        if (lookup.accessFailure === 'forbidden' && evidencePath)
          return Promise.resolve(Response.json({ message: 'Payment review access denied.' }, { status: 403 }));
        if (deniedLookup || deniedEvidence) {
          const headers = new Headers(options?.headers);
          headers.delete('Authorization');
          return request(resource, { ...options, headers, credentials: 'omit' }).then(response => {
            lookup.deniedStatus = response.status;
            return response;
          });
        }
        if (url.pathname === '/api/admin/cancellation-payments/by-order/4321')
          return Promise.resolve(Response.json({ data: { orderId: 4321, businessName: 'Fixture Cafe', paymentState: 'review',
            reviewReason: 'provider_refused', reviewDetail: 'refund_failed: insufficient_funds' } }));
        if (url.pathname === '/api/admin/issues' && url.searchParams.get('orderId') === '789') {
          lookup.supportReads = (lookup.supportReads || 0) + 1;
          return Promise.resolve(Response.json({ data: [{
            id: 987, orderId: 789, businessName: 'Fixture Cafe', category: 'missing_item', affectedItems: [],
            status: 'refund_settlement_review', settlementReviewRefundId: lookup.refundId || 're_fixture_first',
            failedCardRefundCents: 950, requestedCents: 950, currency: 'usd',
          }] }));
        }
        if (url.pathname === '/api/admin/issues/987/settlement')
          return Promise.resolve(Response.json({ data: { state: 'available', ledger: 'verified' } }));
        if (url.pathname === '/api/admin/issues/987/settlement/resolve') {
          lookup.remittanceWrites = (lookup.remittanceWrites || 0) + 1;
          return Promise.resolve(Response.json({ message: 'Synthetic refund writes are isolated' }, { status: 409 }));
        }
        if (url.pathname === '/api/admin/wallet-transfers') {
          lookup.walletReads++;
          return Promise.resolve(Response.json({ data: lookup.walletReads === 1 ? [] : [
            { orderId: 870, businessName: 'Waiting Cafe', merchantCents: 700, currency: 'usd', state: 'awaiting_balance' },
            { orderId: 871, businessName: 'River Bakery', merchantCents: 1285, currency: 'eur', state: 'review' },
          ] }));
        }
        if (url.pathname.startsWith('/api/admin/wallet-transfers/')) {
          lookup.walletWrites++;
          return Promise.resolve(Response.json({ message: 'Synthetic transfer writes are isolated' }, { status: 409 }));
        }
        if (url.pathname === '/api/admin/connect-transfer-balance') {
          lookup.balanceReads++;
          const data = lookup.balanceReads === 1
            ? { state: 'unavailable' }
            : { state: 'current', rows: [
                { currency: 'eur', availableCents: 2500, pendingCents: 150 },
                { currency: 'usd', availableCents: 2501, pendingCents: lookup.balanceReads === 2 ? -11821 : 0 },
              ] };
          return Promise.resolve(Response.json({ data }));
        }
        if (url.pathname === '/api/admin/destination-settlements') {
          lookup.destinationReads++;
          if (lookup.destinationReads === 1 || lookup.failDestination)
            return Promise.resolve(Response.json({ message: 'Unavailable' }, { status: 503 }));
          return Promise.resolve(Response.json({ data: [{ orderId: 456, businessName: 'Fixture Cafe', amountCents: 1950, currency: 'usd' }] }));
        }
        if (url.pathname === '/api/admin/unplaced-group-payments') {
          lookup.groupReads = (lookup.groupReads || 0) + 1;
          if (lookup.groupReads === 1)
            return Promise.resolve(Response.json({ message: 'Unavailable' }, { status: 503 }));
          if (lookup.groupReads > 2) {
            return request(resource, options).then(response => {
              lookup.groupStatus = response.status;
              lookup.groupCache = response.headers.get('cache-control');
              return response;
            });
          }
          const shared = { businessName: 'Fixture Bistro', totalShares: 2, pendingCardCents: 0, timeZone: 'Europe/Berlin', placeBy: '2026-12-18T12:37:46.000Z', currency: 'eur' };
          return Promise.resolve(Response.json({ data: [
            { ...shared, groupId: 12, unconfirmedCents: 0, paidShares: 2, state: 'ready', paidCents: 2577, pendingCards: 0 },
            { ...shared, groupId: 13, pendingCardCents: 859, unconfirmedCents: 859, paidShares: 0, state: 'cancelled', paidCents: 0, pendingCards: 1 },
            { ...shared, groupId: 15, unconfirmedCents: 1718, paidShares: 1, state: 'expired', paidCents: 859, pendingCards: 0 },
            { ...shared, groupId: 16, totalShares: 3, unconfirmedCents: 1718, pendingCardCents: 618, paidShares: 1, state: 'waiting', paidCents: 859, pendingCards: 1 },
            { ...shared, groupId: 14, unconfirmedCents: 1718, paidShares: 1, state: 'waiting', paidCents: 859, pendingCards: 0 },
          ] }));
        }
        if (['/api/admin/cancellation-payments/321/retry', '/api/admin/cancellation-payments/322/retry'].includes(url.pathname)) {
          lookup.refundWrites++;
          return Promise.resolve(Response.json({ data: {} }));
        }
        if (url.pathname === '/api/admin/cancellation-payments') {
          return Promise.resolve(Response.json({ data: [
            { id: 321, orderId: 654, businessName: 'Fixture Cafe', source: 'kitchen', paymentState: 'review', totalCents: 1950, currency: 'usd' },
            { id: 322, orderId: 655, businessName: 'Second Shop', source: 'checkout', paymentState: 'review', totalCents: 800, currency: 'eur' },
          ] }));
        }
        if (url.pathname === '/api/admin/cancellation-payments/321/refund-evidence') {
          lookup.evidenceReads++;
          if (lookup.evidenceReads === 3) {
            return new Promise((_, reject) => options?.signal?.addEventListener('abort', () => {
              lookup.evidenceAborted++;
              reject(options.signal.reason);
            }, { once: true }));
          }
          const cardUnavailable = lookup.evidenceReads === 1;
          return Promise.resolve(Response.json({ data: { state: 'verified', currency: 'usd', capturedCents: 1950,
            merchantTransferUnconfirmed: lookup.evidenceReads === 4,
            refundedCents: lookup.evidenceReads === 4 ? 1000 : 500, pendingCents: lookup.evidenceReads === 4 ? 100 : 0,
            reimbursedCents: lookup.evidenceReads === 4 ? 250 : 0,
            retryableCents: cardUnavailable ? 0 : lookup.evidenceReads === 4 ? 600 : 1450, cardUnavailable, disputed: false } }));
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
  const login = new URL('/login', origin)
  login.searchParams.set('next', paymentReviewUrl.slice(origin.length))
  await cdp.send('Page.navigate', { url: login.href })
  await signIn()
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
  // The first sign-in can still redirect through onboarding. Check the live
  // queue from the destination, once navigation can no longer abort the read.
  const support = await cdp.evaluate<{ status: number, hasQueue: boolean }>(`(async () => {
    const response = await fetch('/api/admin/issues?includeResolved=1', { cache: 'no-store' });
    const body = await response.json();
    return { status: response.status, hasQueue: Array.isArray(body.data) };
  })()`)
  assert.deepEqual(support, { status: 200, hasQueue: true }, 'The operator browser session opens the real Order Support API')

  await waitFor(() => cdp.evaluate(`
    window.paymentReviewFixture?.calls > 0 &&
      Array.from(document.querySelectorAll('#marketplace-cancellation-result p')).some(
        line => line.getClientRects().length && line.textContent.includes('could not be loaded')
      )
  `), 20_000, { label: 'Payment Review displays an unavailable lookup' })
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.calls'), 1, 'The deep link looks up the order once')

  const destination = 'section[aria-labelledby=marketplace-destination-settlements]'
  const wallet = 'section[aria-labelledby=marketplace-wallet-transfers]'
  const hasText = (selector: string, text: string) => cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`)
  await waitFor(() => hasText(`${destination} [role=alert]`, 'Card settlements could not be loaded'), 10_000)
  await waitFor(() => hasText(wallet, 'No pending transfers for active or completed orders'), 10_000)
  await waitFor(() => cdp.evaluate(`document.querySelector('${wallet}')?.innerText.includes('Review cancelled orders')`), 10_000)
  await click(cdp, { selector: `${wallet} a`, text: 'Review cancelled orders' })
  await waitFor(() => cdp.evaluate(`
    document.activeElement?.id === 'marketplace-cancellations'
      && document.querySelector('[data-cancellation-id="321"]')?.innerText.includes('Fixture Cafe')
      && document.activeElement.getBoundingClientRect().top >= 0
      && document.activeElement.getBoundingClientRect().bottom <= innerHeight
  `), 5000, { label: 'An empty transfer list still leads to unresolved cancellations' })
  const groups = 'section[aria-labelledby=marketplace-group-payments]'
  await waitFor(() => hasText(`${groups} [role=alert]`, 'Could not load group payments'), 10_000)
  await click(cdp, { selector: `${groups} button`, text: 'Try again' })
  await waitFor(() => cdp.evaluate(`(() => {
    const paid = document.querySelector('[data-group-payment="12"]');
    const pending = document.querySelector('[data-group-payment="13"]');
    return paid?.innerText.includes('All shares paid') && paid.innerText.includes('25.77')
      && paid.querySelector('time')?.dateTime === '2026-12-18T12:37:46.000Z'
      && pending?.innerText.includes('Unconfirmed cards 1') && pending.innerText.includes('Group closed')
      && !pending.innerText.includes('Paid') && paid.getBoundingClientRect().right <= innerWidth;
  })()`), 10_000, { label: 'Narrow Payment Review distinguishes paid groups from unsettled cards' })
  const partial = '[data-group-payment="14"]'
  assert.ok(await hasText(partial, 'Shares paid: 1 / 2'))
  const groupText = (id: number) => cdp.evaluate<string>(`document.querySelector('[data-group-payment="${id}"]').innerText`)
  const waiting = await groupText(14)
  assert.match(waiting, /Unconfirmed amount\s+€17\.18/)
  assert.match(waiting, /Paid\s+€8\.59/)
  assert.match(waiting, /No pending card payments/)
  const mixed = await groupText(16)
  assert.match(mixed, /Unconfirmed amount\s+€17\.18/)
  assert.match(mixed, /Including pending card payments\s+€6\.18/)
  assert.doesNotMatch(mixed, /No pending card payments/)
  for (const id of [12, 13, 15])
    assert.doesNotMatch(await groupText(id), /Unconfirmed amount|Including pending card payments|No pending card payments/)
  assert.ok(await hasText(partial + ' time', 'GMT+1'))
  assert.ok(await hasText(partial + ' time', '1:37'))
  assert.ok(await cdp.evaluate(`document.querySelector('${partial}').scrollWidth <= innerWidth`))
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.calls'), 1, 'Group retry preserves the order lookup')
  const walletReads = await cdp.evaluate<number>('window.paymentReviewFixture.walletReads')
  const retryFits = await waitFor(() => cdp.evaluate(`(() => {
    const control = document.querySelector('${destination} button');
    if (innerWidth !== 320 || !control?.getClientRects().length) return null;
    const rect = control.getBoundingClientRect();
    return { height: rect.height, left: rect.left, right: rect.right, minHeight: getComputedStyle(control).minHeight,
      scrollWidth: document.documentElement.scrollWidth,
      parents: [control.parentElement, control.closest('section'), document.querySelector('${review}'), control.closest('.marketplace-shell')].map(node =>
        [node?.getBoundingClientRect().left, node?.clientWidth, node?.scrollWidth]) };
  })()`), 10_000, { label: 'The retry is visible at 320px' })
  assert.ok(retryFits.left >= 0 && retryFits.right <= 320 && retryFits.height >= 44, `Panel retry fits with a 44px touch target: ${JSON.stringify(retryFits)}`)
  await click(cdp, { selector: `${destination} button`, text: 'Try again' })
  await waitFor(() => hasText(destination, 'Fixture Cafe'), 10_000, { label: 'Only the card settlement panel recovers' })
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.destinationReads'), 2)
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.walletReads'), walletReads)
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.calls'), 1, 'Panel recovery preserves the cancellation lookup')
  assert.equal(await cdp.evaluate('new URLSearchParams(location.search).get("orderId")'), '123')
  const balance = 'section[aria-labelledby=marketplace-transfer-balance]'
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${balance} [role=alert]'))`), 10_000)
  await click(cdp, { selector: `${balance} button`, text: 'Try again' })
  await waitFor(() => hasText(`${balance} table`, 'EUR'), 10_000, { label: 'A provider-unavailable balance recovers' })
  const balanceWarning = balance + ' [data-negative-balance]'
  await waitFor(() => hasText(balanceWarning, 'Negative balance'), 5000, { label: 'Payment Review explains a negative pending balance' })
  assert.equal(await cdp.evaluate('innerWidth'), 320)
  assert.equal(await cdp.evaluate(`document.querySelector('${balanceWarning}').getBoundingClientRect().right <= innerWidth`), true)
  assert.equal(await cdp.evaluate(`document.querySelector('${balance} table').getBoundingClientRect().right <= innerWidth`), true)
  await resizeViewport(1280, 900, false)
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.balanceReads'), 2)
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.destinationReads'), 2)
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.walletReads'), walletReads)
  console.log('Marketplace retried its failed card settlements at 320px and recovered a provider-unavailable balance.')

  await click(cdp, { selector: `${review} button`, text: 'Refresh' })
  await waitFor(() => cdp.evaluate(`window.paymentReviewFixture.balanceReads === 3
    && document.querySelector('${balance} table')?.innerText.includes('USD')
    && !document.querySelector('${balanceWarning}')?.getClientRects().length`), 10_000, { label: 'Refresh clears the negative balance warning once funds recover' })
  await waitFor(() => cdp.evaluate('window.paymentReviewFixture.calls === 2'), 10_000, { label: 'Refresh retries the unavailable lookup' })
  await waitFor(() => cdp.evaluate(`(() => {
    const panel = document.querySelector('${groups}');
    return window.paymentReviewFixture.groupStatus === 200 &&
      window.paymentReviewFixture.groupCache === 'private, no-store' &&
      (panel?.querySelector('article')?.getClientRects().length || panel?.innerText.includes('No payments awaiting a group order.'));
  })()`), 15_000, { label: 'Refresh loads the private group queue from the authorized dashboard API' })
  await click(cdp, { selector: `${review} form button`, text: 'Clear search' })
  await waitFor(() => cdp.evaluate(`
    window.paymentReviewFixture.aborted === 1 &&
      !new URLSearchParams(location.search).has('orderId') &&
      document.querySelector('#marketplace-cancellation-order')?.value === '' &&
      !document.querySelector('#marketplace-cancellation-result')?.getClientRects().length
  `), 10_000, { label: 'Clear search cancels and clears the pending lookup' })
  console.log('Marketplace Payment Review retried and canceled a failed order lookup.')

  await resizeViewport(320, 740, true)
  await waitFor(() => hasText(wallet, 'River Bakery'), 10_000, { label: 'Refresh shows a transfer requiring review' })
  assert.equal(await cdp.evaluate(`document.querySelectorAll('${wallet} article button').length`), 1, 'Only a transfer in review can be rechecked')
  await click(cdp, { selector: `${wallet} article button`, text: 'Recheck transfer' })
  await waitFor(() => hasText('dialog[open]', 'Check Stripe for the original transfer'), 10_000)
  const confirmation = await cdp.evaluate<string>(`document.querySelector('dialog[open]')?.innerText`)
  assert.ok(confirmation.includes('Order #871') && confirmation.includes('River Bakery') && confirmation.includes('€12.85'), 'The operator can verify the selected order, merchant and exact proceeds before retrying')
  assert.ok(!confirmation.includes('Waiting Cafe'))
  assert.ok(await cdp.evaluate(`document.querySelector('dialog[open]').scrollWidth <= innerWidth`))
  await click(cdp, { selector: 'dialog[open] button', text: 'Cancel' })
  await waitFor(() => cdp.evaluate(`!document.querySelector('dialog[open]')`), 5000)
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.walletWrites'), 0)
  await resizeViewport(1280, 900, false)

  const cancellation = '[data-cancellation-id="321"]'
  const openEvidence = () => click(cdp, { selector: `${cancellation} button`, text: 'View Stripe refund' })
  const refreshReview = () => click(cdp, { selector: `${review} button`, text: 'Refresh' })
  await openEvidence()
  await waitFor(() => hasText(cancellation, 'Arrange another way to reimburse the buyer'), 10_000)
  assert.equal(await hasText(cancellation, 'Check payment again'), false, 'A verified unavailable card prevents a repeat refund check')
  await refreshReview()
  await waitFor(() => hasText(cancellation, 'Check payment again'), 10_000, { label: 'Refresh uses the latest card evidence in the same row' })
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.evidenceReads'), 2)
  assert.equal(await hasText(cancellation, 'Arrange another way to reimburse the buyer'), false)

  await openEvidence()
  await waitFor(() => hasText(cancellation, 'Checking the original card charge'), 10_000)
  await refreshReview()
  await waitFor(() => hasText(cancellation, '$10.00'), 10_000, { label: 'Refresh replaces an in-flight evidence read' })
  await waitFor(() => hasText(cancellation, 'Merchant transfer unconfirmed'), 10_000)
  assert.deepEqual(await cdp.evaluate('[window.paymentReviewFixture.evidenceReads, window.paymentReviewFixture.evidenceAborted]'), [4, 1])
  console.log('Marketplace refresh rechecks the open refund evidence and cancels its superseded read.')

  await resizeViewport(320, 740, true)
  await click(cdp, { selector: `${cancellation} button`, text: 'Check payment again' })
  await waitFor(() => hasText('dialog[open]', 'Check Stripe for existing refunds'), 10_000)
  const refundDialog = await cdp.evaluate<string>(`document.querySelector('dialog[open]')?.innerText`)
  for (const detail of ['Order #654', 'Fixture Cafe', 'Order total: $19.50', 'Refund outstanding: $7.00', 'Of that, pending at Stripe: $1.00', 'Merchant transfer unconfirmed'])
    assert.ok(refundDialog.includes(detail), `Missing refund confirmation detail: ${detail}`)
  assert.ok(await cdp.evaluate(`document.querySelector('dialog[open]').scrollWidth <= innerWidth`))
  await click(cdp, { selector: 'dialog[open] button', text: 'Cancel' })
  await waitFor(() => cdp.evaluate(`!document.querySelector('dialog[open]')`), 5000)
  assert.ok(await hasText(cancellation, 'Reimbursed separately'))
  assert.ok(await hasText(cancellation, '$2.50'))
  assert.ok(await hasText(cancellation, '$7.00'))
  await click(cdp, { selector: '[data-cancellation-id="322"] button', text: 'Check payment again' })
  await waitFor(() => hasText('dialog[open]', 'Order #655'), 5000)
  const otherDialog = await cdp.evaluate<string>(`document.querySelector('dialog[open]')?.innerText`)
  assert.ok(otherDialog.includes('Second Shop') && otherDialog.includes('Order total: €8.00'))
  assert.doesNotMatch(otherDialog, /Refund outstanding|Of that, pending at Stripe|Merchant transfer unconfirmed|Fixture Cafe/)
  await click(cdp, { selector: 'dialog[open] button', text: 'Cancel' })
  await waitFor(() => cdp.evaluate(`!document.querySelector('dialog[open]')`), 5000)
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.refundWrites'), 0)
  await resizeViewport(1280, 900, false)

  await cdp.evaluate('window.paymentReviewFixture.failDestination = true')
  await click(cdp, { selector: `${review} button`, text: 'Refresh' })
  await waitFor(() => hasText(`${destination} [role=alert]`, 'Card settlements could not be loaded'), 10_000)
  await cdp.evaluate('window.expiredMarketplaceSession = true')
  await click(cdp, { selector: `${destination} button`, text: 'Try again' })
  const retrySignIn = await waitFor(() => cdp.evaluate<string | null>('document.querySelector("div[role=alert] a")?.getAttribute("href") ?? null'), 15_000)
  const retryTarget = new URL(retrySignIn, origin)
  assert.equal(retryTarget.pathname, '/login')
  const returnQuery = new URL(retryTarget.searchParams.get('next') ?? '', origin).searchParams
  assert.equal(returnQuery.get('section'), 'paymentReview')
  assert.equal(returnQuery.get('panel'), 'destination')

  await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=orderSupport&locale=en&orderId=789` })
  const supportRow = '#support-report-987'
  const reference = `${supportRow} input`
  const referenceValue = () => cdp.evaluate<string | undefined>(`document.querySelector('${reference}')?.value`)
  const verifyBalance = () => click(cdp, { selector: `${supportRow} button`, text: 'Check Stripe balance' })
  const reloadSupport = () => click(cdp, { selector: `${orderSupport} button`, text: 'Refresh' })
  await verifyBalance()
  await click(cdp, reference)
  await cdp.send('Input.insertText', { text: 'Synthetic transfer R402' })
  assert.equal(await referenceValue(), 'Synthetic transfer R402')

  await reloadSupport()
  await waitFor(() => cdp.evaluate(`window.paymentReviewFixture.supportReads === 2
    && document.querySelector('${supportRow}')?.getClientRects().length && !document.querySelector('${reference}')`),
  10_000, { label: 'refresh hides reimbursement until evidence is checked again' })
  await verifyBalance()
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${reference}')?.getClientRects().length)`), 10_000)
  assert.equal(await referenceValue(), 'Synthetic transfer R402', 'Refreshing the same refund preserves its unsent reference')

  await cdp.evaluate("window.paymentReviewFixture.refundId = 're_fixture_replacement'")
  await reloadSupport()
  await waitFor(() => hasText(supportRow, 're_fixture_replacement'), 10_000)
  await verifyBalance()
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${reference}')?.getClientRects().length)`), 10_000)
  assert.equal(await referenceValue(), '', 'The replacement refund does not reuse the earlier reference')
  assert.equal(await cdp.evaluate('window.paymentReviewFixture.remittanceWrites ?? 0'), 0)
  console.log('Order Support keeps a reference for the same refund through refresh and clears it when the refund changes.')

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

  const recordSearches: string[] = []
  cdp.on('Network.requestWillBeSent', ({ request }) => {
    if (new URL(request.url).pathname === '/api/dashboard/search')
      recordSearches.push(request.method)
  })
  for (const [locale, labels] of Object.entries(marketplaceLabels)) {
    await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=orderSupport&locale=${locale}` })
    const actualLabels = await waitFor(() => cdp.evaluate<{ labels: string[], adminOnly: number } | null>(`(() => {
      const queue = document.querySelector('${orderSupport}');
      if (queue?.closest('[lang]')?.lang !== ${JSON.stringify(locale)} || !queue.getClientRects().length
        || !queue.querySelector('#marketplace-support-order')?.getClientRects().length
        || document.readyState !== 'complete')
        return null;
      const anchors = Array.from(document.querySelectorAll('a[href]')).filter(link => link.getClientRects().length);
      const linksTo = ${linksTo};
      const labels = ${JSON.stringify(marketplaceLinks)}.map(path => anchors.find(link => linksTo(link, path))?.textContent.trim());
      if (labels.includes(undefined))
        return null;
      return { labels, adminOnly: anchors.filter(link => {
        const pathname = new URL(link.href).pathname;
        return pathname === '/models' || pathname.startsWith('/models/') || ${JSON.stringify(adminOnlyLinks)}.includes(pathname);
      }).length };
    })()`), 20_000, { label: `Marketplace sidebar for ${locale}` })
    assert.deepEqual(actualLabels, { labels, adminOnly: 0 }, `Marketplace labels in ${locale}, and no administrator-only model pages`)
    await verifyQueueSearch(locale === 'de' ? 'Zahlungsprüfung' : locale === 'nl' ? 'Betalingscontrole' : 'Payment review')
    await verifyQueueSearch(locale === 'de' ? 'Kurierabdeckung' : locale === 'nl' ? 'Koeriersdekking' : 'Courier coverage')
    await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=paymentReview&locale=${locale}` })
    await waitFor(() => hasText('#marketplace-group-payments', locale === 'de' ? 'Gruppenzahlungen vor der Bestellung' : locale === 'nl' ? 'Groepsbetalingen vóór het bestellen' : 'Group payments before placement'), 10_000)
    await click(cdp, `${groups} button`)
    const sharesLabel = locale === 'de' ? 'Bezahlte Anteile' : locale === 'nl' ? 'Betaalde delen' : 'Shares paid'
    await waitFor(() => hasText(partial, sharesLabel + ': 1 / 2'), 10_000)
    const noCards = locale === 'de' ? 'Keine offenen Kartenzahlungen' : locale === 'nl' ? 'Geen openstaande kaartbetalingen' : 'No pending card payments'
    const cardAmount = locale === 'de' ? 'Davon offene Kartenzahlungen' : locale === 'nl' ? 'Waarvan openstaande kaartbetalingen' : 'Including pending card payments'
    assert.ok((await groupText(14)).includes(noCards))
    assert.ok((await groupText(16)).includes(cardAmount))
    assert.ok(await cdp.evaluate(`Array.from(document.querySelectorAll('[data-group-payment]')).every(row => row.scrollWidth <= row.clientWidth && row.getBoundingClientRect().right <= innerWidth)`), 'Group payment details fit in ' + locale)
  }
  assert.deepEqual(recordSearches, [], 'Operator navigation does not query admin-only records')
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

  const lookupReturn = '/marketplace?section=paymentReview&locale=nl&orderId=4321'
  await resizeViewport(320, 700, true)
  const { identifier } = await cdp.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      window.queueWrites = [];
      window.fetch = async (resource, options) => {
        const path = new URL(resource instanceof Request ? resource.url : resource, location.href).pathname;
        if (path === '/api/admin/delivery-issues') {
          const pier = { stopId: 41, orderId: 704, businessName: 'Pier Kitchen', type: 'pickup', canRetry: true, canCancel: true };
          const hill = { stopId: 42, orderId: 705, businessName: 'Hill Cafe', type: 'dropoff', paymentState: 'review' };
          const bakery = { stopId: 43, orderId: 706, businessName: 'Sun Bakery', type: 'pickup', canRetry: true };
          const read = window.deliveryReads = (window.deliveryReads || 0) + 1;
          if (read > 1)
            await new Promise(resolve => { window.releaseDeliveryRead = resolve });
          return Response.json({ handovers: [], canRecover: false, data: read === 2 ? [hill, bakery, pier] : [pier, hill] });
        }
        if (path === '/api/admin/dine-refunds')
          return Response.json({ data: [
            { id: 81, businessName: 'Bay Bistro', tabId: 712, tableName: 'B4', shareNumber: 1, amountCents: 2000, currency: 'eur', state: 'review', reason: 'ledger' },
            { id: 82, businessName: 'Bay Bistro', tabId: 712, tableName: 'B4', shareNumber: 2, amountCents: 1250, currency: 'eur', state: 'review', reason: 'confirmation' },
          ] });
        if (path.startsWith('/api/admin/delivery-issues/') || path.startsWith('/api/admin/dine-refunds/')) {
          window.queueWrites.push(path);
          return Response.json({}, { status: 409 });
        }
        return request(resource, options);
      };
    })()`,
  })
  async function dismissConfirmation(selector: string, text: string, details: string[], excluded: RegExp) {
    await click(cdp, { selector, text })
    await waitFor(() => hasText('dialog[open]', text), 5000)
    const prompt = await cdp.evaluate<string>(`document.querySelector('dialog[open]').innerText`)
    for (const detail of details)
      assert.ok(prompt.includes(detail), `${text} must identify ${detail}`)
    assert.doesNotMatch(prompt, excluded)
    assert.ok(await cdp.evaluate(`document.querySelector('dialog[open]').scrollWidth <= innerWidth`))
    await click(cdp, { selector: 'dialog[open] button', text: 'Cancel' })
    await waitFor(() => cdp.evaluate(`!document.querySelector('dialog[open]')`), 5000)
    assert.deepEqual(await cdp.evaluate('window.queueWrites'), [])
  }
  await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=deliveryIssues&locale=en` })
  const delivery = 'section[aria-labelledby=marketplace-delivery-issues]'
  await waitFor(() => hasText(delivery, 'Hill Cafe'), 10_000)
  for (const stops of [[42, 43, 41], [41, 42]]) {
    await click(cdp, { selector: delivery + ' button', text: 'Refresh' })
    await waitFor(() => cdp.evaluate<boolean>(`typeof window.releaseDeliveryRead === 'function'`), 5000)
    assert(await cdp.evaluate<boolean>(`(() => {
      const pier = document.querySelector('[data-delivery-stop="41"]')
      const actions = [...pier.querySelectorAll('button')]
      const link = pier.querySelector('a[href*="orderSupport"]')
      link.focus()
      window.focusedDelivery = link
      return document.activeElement === link && actions.length === 2 && actions.every(button => button.disabled)
    })()`), 'Only safe links remain active while the delivery queue refreshes')
    await cdp.evaluate('window.releaseDeliveryRead(); delete window.releaseDeliveryRead')
    await waitFor(() => cdp.evaluate<boolean>(`[...document.querySelectorAll('[data-delivery-stop]')].map(row => row.dataset.deliveryStop).join() === '${stops.join()}' && !document.querySelector('[data-delivery-stop="41"] button').disabled`),
      5000, { label: 'delivery stops in the refreshed order ' + stops.join() })
    assert(await cdp.evaluate<boolean>(`document.activeElement === window.focusedDelivery && document.activeElement.closest('article').dataset.deliveryStop === '41'`),
      'Keyboard focus follows the same delivery when another stop appears or leaves')
  }
  for (const action of ['Retry pickup', 'Cancel order'])
    await dismissConfirmation(delivery + ' button', action, ['Order #704', 'Pier Kitchen'], /Hill Cafe|#705/)
  await dismissConfirmation(delivery + ' button', 'Check payment again', ['Order #705', 'Hill Cafe'], /Pier Kitchen|#704/)

  await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=paymentReview&locale=en` })
  await waitFor(() => hasText(review, 'Bay Bistro'), 10_000)
  await dismissConfirmation('[data-dine-refund="82"] button', 'Check refund status', ['Bay Bistro', 'Bill #712', 'Table B4', 'Share 2', '€12.50'], /Share 1|€20/)
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
  console.log('Marketplace confirms the selected delivery and the individual diner share at 320px.')

  await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=paymentReview&locale=nl` })
  await click(cdp, '#marketplace-cancellation-order')
  await cdp.send('Input.insertText', { text: '4321' })
  await cdp.evaluate("window.paymentReviewFixture.accessFailure = 'lookup'")
  await click(cdp, { selector: `${review} form button`, text: 'Annulering zoeken' })
  await waitFor(() => cdp.evaluate('window.paymentReviewFixture.deniedStatus === 401'), 10_000,
    { label: 'the actual cancellation lookup returns unauthenticated after session expiry' })
  const lookupSignIn = await waitFor(() => cdp.evaluate<string | null>(`document.querySelector('${signInLink}')?.getAttribute('href') ?? null`), 10_000,
    { label: 'the cancellation lookup offers sign-in after its session expires' })
  assert.equal(new URL(lookupSignIn, origin).searchParams.get('next'), lookupReturn)
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('${review}')?.getClientRects().length)`), false, 'An unauthorized lookup removes the sensitive payment queue')
  await cdp.send('Network.clearBrowserCookies', {})
  await click(cdp, signInLink)
  await signIn()
  await waitFor(() => hasText('#marketplace-cancellation-order-title', 'Fixture Cafe'), 20_000,
    { label: 'signing in restores the same cancellation lookup' })
  const restored = 'article[aria-labelledby="marketplace-cancellation-order-title"]'
  assert(await hasText(restored, 'Stripe heeft dit verzoek geweigerd en zou het opnieuw weigeren.'))
  assert(await hasText(restored, 'refund_failed: insufficient_funds'))
  assert(await cdp.evaluate(`document.querySelector('${restored}').scrollWidth <= document.querySelector('${restored}').clientWidth`),
    'The provider detail fits the restored order at 320px')
  assert.deepEqual(await cdp.evaluate(`({
    path: location.pathname,
    section: new URLSearchParams(location.search).get('section'),
    order: new URLSearchParams(location.search).get('orderId'),
    language: document.querySelector('${review}')?.closest('[lang]')?.lang,
  })`), { path: '/marketplace', section: 'paymentReview', order: '4321', language: 'nl' })

  async function checkEvidenceAccess(accessFailure: 'evidence' | 'forbidden') {
    await cdp.send('Page.navigate', { url: `${origin}/marketplace?section=paymentReview&locale=en` })
    await waitFor(() => hasText(cancellation, 'Fixture Cafe'), 10_000)
    await cdp.evaluate(`window.paymentReviewFixture.accessFailure = ${JSON.stringify(accessFailure)}`)
    await openEvidence()
  }

  await checkEvidenceAccess('forbidden')
  await waitFor(() => hasText('.marketplace-shell div[role=alert]', 'Payment review access denied.'), 10_000,
    { label: 'forbidden refund evidence shows the permission error' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('.marketplace-shell div[role=alert] :is(a,button)'))`), false,
    'A permission denial offers neither sign-in nor retry')

  await checkEvidenceAccess('evidence')
  await waitFor(() => cdp.evaluate('window.paymentReviewFixture.deniedStatus === 401'), 10_000,
    { label: 'the actual Stripe evidence endpoint returns unauthenticated' })
  const evidenceSignIn = await waitFor(() => cdp.evaluate<string | null>(`document.querySelector('${signInLink}')?.getAttribute('href') ?? null`), 10_000,
    { label: 'the refund evidence check also offers sign-in after its session expires' })
  assert.equal(new URL(evidenceSignIn, origin).searchParams.get('next'), '/marketplace?section=paymentReview&locale=en')
  console.log('Payment Review offers sign-in when a cancellation lookup or Stripe evidence loses authorization.')
  // First-run onboarding has now returned the operator to the requested queue.
  await verifyMarketplaceOverview(cdp, origin)
  await verifyMarketplaceBalances(cdp, origin, signIn)
  await verifyMarketplaceCoverage(cdp, origin, signIn)
  await verifyMarketplaceListings(cdp, origin)
}
catch (error) {
  const state = await cdp.evaluate(`({
      lookup: window.paymentReviewFixture ?? null,
      path: location.pathname,
      section: new URLSearchParams(location.search).get('section'),
      locale: new URLSearchParams(location.search).get('locale'),
      pageReady: document.readyState,
      focusedTag: document.activeElement?.tagName,
      focusedId: document.activeElement?.id ?? null,
      hash: location.hash,
      searchVisible: Boolean(document.querySelector('[data-dashboard-global-search-input]')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })),
      searchFocused: document.activeElement?.matches('[data-dashboard-global-search-input]'),
      searchEmpty: document.querySelector('[data-dashboard-global-search-input]')?.value === '',
      supportLanguage: document.querySelector('${orderSupport}')?.closest('[lang]')?.lang,
      marketplaceLinks: Array.from(document.querySelectorAll('a[href]')).filter(link => {
        const pathname = new URL(link.href).pathname;
        return pathname === '/models' || pathname.startsWith('/models/') || [...${JSON.stringify(marketplaceLinks)}, ...${JSON.stringify(adminOnlyLinks)}].some(path => (${linksTo})(link, path));
      }).map(link => [link.textContent.trim(), link.getClientRects().length]),
      supportVisible: Boolean(document.querySelector('${orderSupport}')?.getClientRects().length),
      reviewVisible: Boolean(document.querySelector('${review}')?.getClientRects().length),
      orderInUrl: new URLSearchParams(location.search).has('orderId'),
      inputEmpty: document.querySelector('#marketplace-cancellation-order')?.value === '',
      resultVisible: Boolean(document.querySelector('#marketplace-cancellation-result')?.getClientRects().length),
  })`).catch(() => null)
  // Keep only form presence. Never attach the response body, headers, or user input.
  const lastDocument = [...loginDocuments.entries()].at(-1)
  const formInResponse = lastDocument?.[1].completed && lastDocument[1].html && lastDocument[1].sameOrigin
    ? await cdp.send('Network.getResponseBody', { requestId: lastDocument[0] })
        .then(({ body, base64Encoded }) => base64Encoded ? null : /<input\b[^>]*\btype=["']email["']/i.test(body))
        .catch(() => null)
    : null
  const signInState = await cdp.evaluate(`({
    emailPresent: Boolean(document.querySelector('form input[type=email]')),
    hasAlert: Boolean(document.querySelector('[data-auth-surface] [role="alert"]')?.textContent.trim()),
    submitting: Boolean(document.querySelector('form button[type=submit]:disabled')),
    emailPopulated: Boolean(document.querySelector('form input[type=email]')?.value),
    passwordPopulated: Boolean(document.querySelector('form input[type=password]')?.value),
  })`).catch(() => null)
  console.error('Payment Review state on failure', JSON.stringify({ ...state, signIns: [...signIns.values()], signInState: { ...signInState, documents: [...loginDocuments.values()], formInResponse, trace: signInTrace } }))
  throw error
}
finally {
  await browser.close()
}
