import { expect, mock, test } from 'bun:test'
import { confirmOrderChange, loadOrderPayment, mountOrderPayment, nativePaymentReturnLink, takeNativePayment } from '../../resources/lib/order-payment'

test('navigating back to an earlier native payment restores that order grant', () => {
  const origin = 'https://native-payment.example.invalid'
  const first = `first.${'a'.repeat(43)}`
  const second = `second.${'b'.repeat(43)}`
  const values = new Map([['tipami.native-payment', first]])
  const returnRef = 'a'.repeat(32)
  const location = { href: `${origin}/payment/native?return=${returnRef}#${first}` }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  let storageBlocked = false
  const globals = {
    location,
    sessionStorage: {
      getItem: (key: string) => {
        if (storageBlocked)
          throw new Error('Browser storage is disabled')
        return values.get(key) ?? null
      },
      setItem: (key: string, value: string) => {
        if (storageBlocked)
          throw new Error('Browser storage is disabled')
        values.set(key, value)
      },
    },
    history: { replaceState: (_data: unknown, _unused: string, url: URL) => { location.href = url.href } },
  }
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, value })

  try {
    const firstPayment = takeNativePayment()
    expect(firstPayment?.nativeToken).toBe(first)
    expect(nativePaymentReturnLink(firstPayment?.nativeReturn)).toBe(`tipami://payment-return?ref=${returnRef}`)
    const earlier = location.href
    expect(new URL(earlier).searchParams.get('attempt')).toBe(firstPayment?.nativeAttempt!)
    expect(earlier).not.toContain(first)
    expect(earlier).not.toContain(returnRef)
    location.href = `${origin}/payment/native#${second}`
    const secondPayment = takeNativePayment()
    expect(secondPayment?.nativeToken).toBe(second)
    expect(nativePaymentReturnLink(secondPayment?.nativeReturn)).toBe('tipami://payment-return')
    expect(secondPayment?.nativeAttempt).not.toBe(firstPayment?.nativeAttempt)
    location.href = earlier
    expect(takeNativePayment()).toEqual(firstPayment!)

    location.href = `${earlier}&return=${'b'.repeat(32)}&payment_intent=pi_fixture&payment_intent_client_secret=pi_fixture_secret&redirect_status=succeeded`
    expect(takeNativePayment()).toEqual(firstPayment!)
    expect(location.href).toBe(earlier)

    location.href = `${origin}/payment/native`
    expect(takeNativePayment()).toBeNull()
    location.href = `${origin}/payment/native?attempt=${'f'.repeat(32)}`
    expect(takeNativePayment()).toBeNull()
    location.href = `${earlier}#invalid-grant`
    expect(takeNativePayment()).toBeNull()
    expect(location.href).toBe(`${origin}/payment/native`)

    values.set('tipami.native-payment-attempts', JSON.stringify({ [firstPayment!.nativeAttempt]: { token: first, expiresAt: 1 } }))
    location.href = earlier
    expect(takeNativePayment()).toBeNull()

    storageBlocked = true
    location.href = `${origin}/payment/native#${first}`
    expect(takeNativePayment()?.nativeToken).toBe(first)
    expect(location.href).not.toContain(first)
    expect(takeNativePayment()).toBeNull()
  }
  finally {
    for (const name of Object.keys(globals)) {
      if (previous[name])
        Object.defineProperty(globalThis, name, previous[name]!)
      else
        Reflect.deleteProperty(globalThis, name)
    }
  }
})

test.each([
  { name: 'Tipami confirms the payment', provider: 'intent', status: 200, verified: false, paid: true, recheck: false },
  { name: 'SEPA is pending', provider: 'intent', status: 200, pending: true, verified: false, paid: false, recheck: false },
  { name: 'SEPA is pending after a lost response', provider: 'intent', status: null, pending: true, verified: false, paid: false, recheck: true },
  { name: 'an empty 200 cannot prove payment', provider: 'intent', status: 200, empty: true, verified: false, paid: false, recheck: true },
  { name: 'an empty 200 follows webhook settlement', provider: 'intent', status: 200, empty: true, verified: true, paid: true, recheck: true },
  { name: 'Tipami’s response is lost after payment', provider: 'intent', status: null, verified: true, paid: true, recheck: true },
  { name: 'Tipami returns a temporary error while payment is pending', provider: 'intent', status: 503, verified: false, paid: false, recheck: true },
  { name: 'Tipami returns a conflict after webhook settlement', provider: 'intent', status: 409, verified: true, paid: true, recheck: true },
  { name: 'the grant expired', provider: 'intent', status: 404, verified: false, paid: false, recheck: false },
  { name: 'Stripe.js rejects after payment', provider: 'reject', status: null, verified: true, paid: true, recheck: true },
  { name: 'Stripe.js reports a connection error after payment', provider: 'offline', status: null, verified: true, paid: true, recheck: true },
  { name: 'Stripe.js returns no intent while payment is pending', provider: 'missing', status: null, verified: false, paid: false, recheck: true },
  { name: 'Stripe.js reports a card decline', provider: 'decline', status: null, verified: false, paid: false, recheck: false },
])('verifies the existing native browser payment when $name', async ({ provider, status, verified, paid, recheck, empty, pending }) => {
  const state = pending ? { processing: true, sepaDebit: true } : {}
  const origin = 'https://native-payment.example.invalid'
  const token = 'scoped-payment-fixture'
  const nativeAttempt = '1234567890abcdef1234567890abcdef'
  const requests: { path: string, body: unknown }[] = []
  const decline = 'Your card has been declined.'
  const confirmPayment = mock(async () => {
    switch (provider) {
      case 'reject': throw new TypeError('Stripe response lost')
      case 'offline': return { error: { type: 'api_connection_error', message: 'Connection lost' } }
      case 'decline': return { error: { type: 'card_error', message: decline } }
      case 'missing': return {}
      default: return { paymentIntent: { id: 'pi_nativefixture' } }
    }
  })
  const request = mock(async (path: string, init?: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init?.body)) })
    if (path === '/api/payment/native/confirm') {
      if (status === null)
        throw new TypeError('Connection closed')
      return status === 200 && !empty ? Response.json({ data: { ok: true, ...state } }) : new Response(null, { status })
    }

    return Response.json({ data: { configured: false, publishableKey: '', paid: verified, ...state, amountCents: 1103, currency: 'eur' } })
  })
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const element = { on() {}, mount() {}, destroy() {} }
  const globals = {
    document: { cookie: 'X-CSRF-Token=fixture' },
    location: { origin, pathname: '/de/payment/native' },
    matchMedia: () => ({ matches: false }),
    Stripe: () => ({ elements: () => ({ create: () => element }), confirmPayment }),
    fetch: request,
  }
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, value })

  try {
    const form = await mountOrderPayment({ nativeToken: token, nativeAttempt }, {
      configured: true, publishableKey: 'pk_test_fixture', clientSecret: 'pi_nativefixture_secret_fixture',
      amountCents: 1103, currency: 'eur',
    }, { isConnected: true } as HTMLElement, () => true, () => {}, () => {})

    expect(await form?.confirm()).toEqual(provider === 'decline'
      ? { paid: false, providerError: decline, refresh: false }
      : { paid, ...state, refresh: !paid && !pending })
    expect(confirmPayment).toHaveBeenCalledTimes(1)
    expect(confirmPayment).toHaveBeenCalledWith(expect.objectContaining({
      confirmParams: { return_url: `${origin}/de/payment/native?attempt=${nativeAttempt}` },
    }))
    expect(requests).toEqual([
      ...(provider === 'intent' ? [{ path: '/api/payment/native/confirm', body: { token, transactionId: 'pi_nativefixture' } }] : []),
      ...(recheck ? [{
        path: '/api/payment/native/intent',
        body: { token, confirmationStatus: provider === 'intent' ? status ?? 'transport' : 'provider' },
      }] : []),
    ])
  }
  finally {
    for (const name of Object.keys(globals)) {
      if (previous[name])
        Object.defineProperty(globalThis, name, previous[name]!)
      else
        Reflect.deleteProperty(globalThis, name)
    }
  }
})

test.each([
  { name: 'lost Stripe response', provider: 'lost', reply: { ok: true }, expected: { paid: true, refresh: false } },
  { name: 'no Stripe intent', provider: 'missing', reply: { ok: true }, expected: { paid: true, refresh: false } },
  { name: 'lost bank response', provider: 'offline', reply: { ok: true, processing: true, sepaDebit: true }, expected: { paid: false, processing: true, sepaDebit: true, refresh: false } },
  { name: 'declined card', provider: 'decline', reply: null, expected: { paid: false, refresh: false, providerError: 'Declined' } },
  { name: 'another intent', provider: 'other', reply: { ok: true }, expected: { paid: false, refresh: true } },
  { name: 'lost Tipami response', first: 'lost', reply: { ok: true }, expected: { paid: true, refresh: false } },
  { name: 'provider outage', first: 'temporary', reply: { ok: true }, expected: { paid: true, refresh: false } },
  { name: 'expired session', first: 'denied', reply: { ok: true }, expected: { paid: false, refresh: true } },
  { name: 'repeated connection loss', first: 'lost', reply: null, expected: { paid: false, refresh: true } },
  { name: 'SEPA debit', reply: { ok: true, processing: true, sepaDebit: true }, expected: { paid: false, processing: true, sepaDebit: true, refresh: false } },
  { name: 'other processing method', reply: { ok: true, processing: true }, expected: { paid: false, processing: true, refresh: false } },
  { name: 'empty confirmation', reply: null, expected: { paid: false, refresh: true } },
  { name: 'unconfirmed payment', reply: { ok: false }, expected: { paid: false, refresh: true } },
  { name: 'canceled confirmation', reply: { ok: true, canceled: true }, expected: { paid: false, refresh: true } },
  { name: 'payment form still open', reply: { ok: true, configured: true }, expected: { paid: false, refresh: true } },
  { name: 'string paid flag', reply: { ok: true, paid: 'false' }, expected: { paid: false, refresh: true } },
  { name: 'conflicting payment state', reply: { ok: true, paid: true, processing: true }, expected: { paid: false, refresh: true } },
  { name: 'invalid processing state', reply: { ok: true, processing: 'true' }, expected: { paid: false, refresh: true } },
])('reports the verified checkout state for $name when SEPA is offered', async ({ reply, expected, provider, first }) => {
  const origin = 'https://native-payment.example.invalid'
  const transactionId = 'pi_sepaprocessing'
  const confirmPayment = mock(async () => {
    if (provider === 'lost')
      throw new TypeError('Stripe response lost')
    if (provider === 'missing')
      return {}
    if (provider === 'offline')
      return { error: { type: 'api_connection_error' } }
    if (provider === 'decline')
      return { error: { type: 'card_error', message: 'Declined' } }
    return { paymentIntent: { id: provider === 'other' ? 'pi_other' : transactionId } }
  })
  const requests: unknown[] = []
  const request = mock(async (path: string, init?: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init?.body)) })
    if (first && requests.length === 1) {
      if (first === 'lost')
        throw new TypeError('Confirmation response lost')
      return new Response(null, { status: first === 'denied' ? 404 : 503 })
    }
    return reply ? Response.json({ data: reply }) : new Response(null)
  })
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const element = { on() {}, mount() {}, destroy() {} }
  const globals = {
    document: { cookie: 'X-CSRF-Token=fixture' },
    location: { origin, pathname: '/de/orders' },
    matchMedia: () => ({ matches: false }),
    Stripe: () => ({ elements: () => ({ create: () => element }), confirmPayment }),
    fetch: request,
  }
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, value })

  try {
    const form = await mountOrderPayment(42, {
      configured: true, publishableKey: 'pk_test_fixture', clientSecret: 'pi_sepaprocessing_secret_fixture', transactionId,
      sepaDebit: true, amountCents: 1490, currency: 'eur',
    }, { isConnected: true } as HTMLElement, () => true, () => {}, () => {})

    expect(await form?.confirm()).toEqual(expected)
    expect(confirmPayment).toHaveBeenCalledTimes(1)
    const checks = provider === 'decline' || provider === 'other' ? 0 : first === 'lost' || first === 'temporary' ? 2 : 1
    expect(requests).toEqual(Array.from({ length: checks }, () => ({
      path: '/api/payment/confirm', body: { orderId: 42, transactionId },
    })))
  }
  finally {
    for (const name of Object.keys(globals)) {
      if (previous[name])
        Object.defineProperty(globalThis, name, previous[name]!)
      else
        Reflect.deleteProperty(globalThis, name)
    }
  }
})

test('refreshes a missing or stale CSRF cookie on native browser payment confirm and retry (#102)', async () => {
  const origin = 'https://native-payment.example.invalid'
  const token = 'scoped-csrf-fixture'
  const nativeAttempt = 'abcdef1234567890abcdef1234567890'
  const calls: Array<{ path: string, csrf: string }> = []
  const signals: Array<AbortSignal | null | undefined> = []
  const doc = { cookie: 'X-CSRF-Token=stale' }
  const confirmPayment = mock(async () => ({ paymentIntent: { id: 'pi_ioscsrf123' } }))
  const request = mock(async (path: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    const csrf = headers['x-csrf-token'] ?? ''
    calls.push({ path, csrf })
    signals.push(init?.signal)
    if (path === '/api/csrf') {
      doc.cookie = 'X-CSRF-Token=fresh64token'
      return new Response(null, { status: 204 })
    }
    if (csrf !== 'fresh64token')
      return new Response(JSON.stringify({ message: 'CSRF token mismatch' }), { status: 403 })
    if (path === '/api/payment/native/confirm')
      return Response.json({ data: { ok: true } }, { status: 200 })
    return Response.json({ data: { configured: false, publishableKey: '', paid: true, amountCents: 1103, currency: 'eur' } })
  })
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const element = { on() {}, mount() {}, destroy() {} }
  const globals = {
    document: doc,
    location: { origin, pathname: '/de/payment/native' },
    matchMedia: () => ({ matches: false }),
    Stripe: () => ({ elements: () => ({ create: () => element }), confirmPayment }),
    fetch: request,
  }
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, value })

  try {
    const form = await mountOrderPayment({ nativeToken: token, nativeAttempt }, {
      configured: true, publishableKey: 'pk_test_fixture', clientSecret: 'pi_ioscsrf123_secret_fixture',
      amountCents: 1103, currency: 'eur',
    }, { isConnected: true } as HTMLElement, () => true, () => {}, () => {})

    expect(await form?.confirm()).toEqual({ paid: true, refresh: false })
    expect(calls).toEqual([
      { path: '/api/payment/native/confirm', csrf: 'stale' },
      { path: '/api/csrf', csrf: '' },
      { path: '/api/payment/native/confirm', csrf: 'fresh64token' },
    ])

    // Missing CSRF cookie on Try again (loadOrderPayment) bootstraps /api/csrf before posting.
    calls.length = 0
    doc.cookie = ''
    const reloaded = await loadOrderPayment({ nativeToken: token, nativeAttempt })
    expect(reloaded.paid).toBe(true)
    expect(calls).toEqual([
      { path: '/api/csrf', csrf: '' },
      { path: '/api/payment/native/intent', csrf: 'fresh64token' },
    ])
    expect(signals).toHaveLength(5)
    for (const signal of signals)
      expect(signal).toBeInstanceOf(AbortSignal)
  }
  finally {
    for (const name of Object.keys(globals)) {
      if (previous[name])
        Object.defineProperty(globalThis, name, previous[name]!)
      else
        Reflect.deleteProperty(globalThis, name)
    }
  }
})

test('an order change requires an explicit settled confirmation', async () => {
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const change = { trackingCode: 'fixture', changeId: 'adjustment' }
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: 'X-CSRF-Token=fixture' } })
    const checks: string[] = []
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async (path: string) => {
      checks.push(path)
      if (checks.length === 1)
        throw new TypeError('Order change confirmation lost')
      return Response.json({ data: { ok: true } })
    } })
    expect(await confirmOrderChange(change)).toBe(true)
    expect(checks).toEqual(Array(2).fill('/api/orders/track/fixture/adjustments/adjustment/confirm'))

    for (const [response, paid] of [
      [new Response(null), false],
      [Response.json({ data: { ok: true, processing: true } }), false],
      [Response.json({ data: { ok: true } }), true],
    ] as const) {
      Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async () => response })
      expect(await confirmOrderChange(change)).toBe(paid)
    }
  }
  finally {
    for (const key of ['document', 'fetch']) {
      if (previous[key])
        Object.defineProperty(globalThis, key, previous[key])
      else
        Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('payment setup rejects malformed and conflicting states for every checkout subject', async () => {
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: 'X-CSRF-Token=fixture' } })
    for (const subject of [12, { trackingCode: 'fixture', changeId: 'change' }, { nativeToken: 'fixture', nativeAttempt: 'attempt' }, { groupCode: 'fixture', shareUuid: 'share' }]) {
      for (const data of [
        ...(typeof subject === 'number' ? [{ configured: true }, { configured: true, transactionId: 1 }, { configured: true, transactionId: ' ' }] : []),
        'paid', {}, { configured: false }, { configured: false, reason: ' ' }, { paid: true }, { configured: 'false', paid: true },
        { configured: false, paid: 'false' }, { configured: false, processing: 'true' },
        { configured: true, paid: true }, { configured: true, processing: true },
        { configured: false, paid: true, processing: true },
        { configured: false, paid: true, canceled: true }, { configured: false, paid: true, ok: false },
      ]) {
        Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async () => Response.json({ data }) })
        await expect(loadOrderPayment(subject)).rejects.toThrow('Order payment is unavailable')
      }
      for (const data of [
        { configured: false, paid: true, processing: false, canceled: false },
        { configured: false, processing: true, sepaDebit: true },
        { configured: false, reason: 'Payment unavailable' },
      ]) {
        Object.defineProperty(globalThis, 'fetch', { configurable: true, value: async () => Response.json({ data }) })
        expect(await loadOrderPayment(subject)).toEqual(data)
      }
    }
  }
  finally {
    for (const key of ['document', 'fetch']) {
      if (previous[key])
        Object.defineProperty(globalThis, key, previous[key])
      else
        Reflect.deleteProperty(globalThis, key)
    }
  }
})
