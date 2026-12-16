import { expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { translateFor } from '../../app/Actions/Locale/translate'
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
  { name: 'Tipami confirms the payment', provider: 'intent', status: 200, body: { data: { ok: true } }, verified: false, paid: true, recheck: false },
  { name: 'Tipami returns an empty HTTP 200 while payment is unpaid', provider: 'intent', status: 200, body: null, verified: false, paid: false, recheck: true },
  { name: 'Tipami returns an empty HTTP 200 after payment settled', provider: 'intent', status: 200, body: null, verified: true, paid: true, recheck: true },
  { name: 'Tipami returns an HTTP 200 without explicit ok: true', provider: 'intent', status: 200, body: { data: {} }, verified: false, paid: false, recheck: true },
  { name: 'Tipami’s response is lost after payment', provider: 'intent', status: null, body: null, verified: true, paid: true, recheck: true },
  { name: 'Tipami returns a temporary error while payment is pending', provider: 'intent', status: 503, body: null, verified: false, paid: false, recheck: true },
  { name: 'Tipami returns a conflict after webhook settlement', provider: 'intent', status: 409, body: null, verified: true, paid: true, recheck: true },
  { name: 'the grant expired', provider: 'intent', status: 404, body: null, verified: false, paid: false, recheck: false },
  { name: 'Stripe.js rejects after payment', provider: 'reject', status: null, body: null, verified: true, paid: true, recheck: true },
  { name: 'Stripe.js reports a connection error after payment', provider: 'offline', status: null, body: null, verified: true, paid: true, recheck: true },
  { name: 'Stripe.js returns no intent while payment is pending', provider: 'missing', status: null, body: null, verified: false, paid: false, recheck: true },
  { name: 'Stripe.js reports a card decline', provider: 'decline', status: null, body: null, verified: false, paid: false, recheck: false },
])('verifies the existing native browser payment when $name', async ({ provider, status, body, verified, paid, recheck }) => {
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
      return body === null ? new Response(null, { status }) : Response.json(body, { status })
    }

    return Response.json({ data: { configured: false, publishableKey: '', paid: verified, amountCents: 1103, currency: 'eur' } })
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
      : { paid, refresh: !paid })
    expect(confirmPayment).toHaveBeenCalledTimes(1)
    expect(confirmPayment).toHaveBeenCalledWith(expect.objectContaining({
      confirmParams: { return_url: `${origin}/de/payment/native?attempt=${nativeAttempt}` },
    }))
    expect(requests).toEqual([
      ...(provider === 'intent' ? [{ path: '/api/payment/native/confirm', body: { token, transactionId: 'pi_nativefixture' } }] : []),
      ...(recheck ? [{ path: '/api/payment/native/intent', body: { token } }] : []),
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

test('distinguishes verified SEPA processing from processing cards and rejects empty HTTP 200 confirmations on web and native (#309)', async () => {
  const origin = 'https://native-payment.example.invalid'
  const token = 'sepa-vs-card-fixture'
  const nativeAttempt = '11223344556677889900aabbccddeeff'
  const confirmPayment = mock(async () => ({ paymentIntent: { id: 'pi_sepaprocessing' } }))
  let handler: (path: string) => Response = () => Response.json({ data: { ok: true, processing: true, sepaDebit: true } }, { status: 200 })
  const request = mock(async (path: string) => handler(path))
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
    const webForm = await mountOrderPayment(42, {
      configured: true, publishableKey: 'pk_test_fixture', clientSecret: 'pi_sepaprocessing_secret_fixture',
      sepaDebit: true, amountCents: 1490, currency: 'eur',
    }, { isConnected: true } as HTMLElement, () => true, () => {}, () => {})

    // 1. Verified selected SEPA debit processing -> carries sepaDebit: true
    handler = () => Response.json({ data: { ok: true, processing: true, sepaDebit: true } }, { status: 200 })
    expect(await webForm?.confirm()).toEqual({ paid: false, processing: true, sepaDebit: true, refresh: false })

    // 2. Processing card on an order that also offered SEPA -> processing without sepaDebit
    handler = () => Response.json({ data: { ok: true, processing: true } }, { status: 200 })
    expect(await webForm?.confirm()).toEqual({ paid: false, processing: true, refresh: false })

    // 3. Empty HTTP 200 or missing ok: true on web confirm -> never treated as paid
    handler = () => new Response(null, { status: 200 })
    expect(await webForm?.confirm()).toEqual({ paid: false, refresh: true })
    handler = () => Response.json({ data: { ok: false } }, { status: 200 })
    expect(await webForm?.confirm()).toEqual({ paid: false, refresh: true })

    // 4. Order change confirm also requires explicit { data: { ok: true } }
    handler = () => new Response(null, { status: 200 })
    expect(await confirmOrderChange({ trackingCode: 'trk_1', changeId: 'chg_1' })).toBe(false)
    handler = () => Response.json({ data: { ok: true } }, { status: 200 })
    expect(await confirmOrderChange({ trackingCode: 'trk_1', changeId: 'chg_1' })).toBe(true)

    // 5. Native uncertain empty HTTP 200 rechecks original grant and distinguishes card vs SEPA processing
    const nativeForm = await mountOrderPayment({ nativeToken: token, nativeAttempt }, {
      configured: true, publishableKey: 'pk_test_fixture', clientSecret: 'pi_sepaprocessing_secret_fixture',
      sepaDebit: true, amountCents: 1490, currency: 'eur',
    }, { isConnected: true } as HTMLElement, () => true, () => {}, () => {})

    handler = (path) => path === '/api/payment/native/confirm'
      ? new Response(null, { status: 200 })
      : Response.json({ data: { configured: false, publishableKey: '', processing: true, amountCents: 1490, currency: 'eur' } })
    expect(await nativeForm?.confirm()).toEqual({ paid: false, processing: true, refresh: false })

    handler = (path) => path === '/api/payment/native/confirm'
      ? new Response(null, { status: 200 })
      : Response.json({ data: { configured: false, publishableKey: '', processing: true, sepaDebit: true, amountCents: 1490, currency: 'eur' } })
    expect(await nativeForm?.confirm()).toEqual({ paid: false, processing: true, sepaDebit: true, refresh: false })

    handler = () => Response.json({ data: { ok: true, processing: true } }, { status: 200 })
    expect(await nativeForm?.confirm()).toEqual({ paid: false, processing: true, refresh: false })

    handler = () => Response.json({ data: { ok: true, processing: true, sepaDebit: true } }, { status: 200 })
    expect(await nativeForm?.confirm()).toEqual({ paid: false, processing: true, sepaDebit: true, refresh: false })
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

test('BuyerOrderPayment gates SEPA timing strictly on verified sepaDebit and provides localized non-SEPA processing copy in en, de, and nl (#309)', () => {
  const source = readFileSync(resolve(import.meta.dir, '../../resources/components/BuyerOrderPayment.stx'), 'utf8')
  expect(source).toContain("payment()?.processing && payment()?.sepaDebit")
  expect(source).toContain("t('checkout.sepa_processing')")
  expect(source).toContain("payment()?.processing && !payment()?.sepaDebit")
  expect(source).toContain("t('checkout.payment_processing')")
  expect(source).toContain('sepaDebit: sepaDebit === true')
  expect(source).toContain('markProcessing(setup, result.sepaDebit === true)')

  for (const locale of ['en', 'de', 'nl'] as const) {
    const sepaCopy = translateFor('checkout.sepa_processing', locale)
    const genericCopy = translateFor('checkout.payment_processing', locale)
    expect(sepaCopy).not.toBe('checkout.sepa_processing')
    expect(genericCopy).not.toBe('checkout.payment_processing')
    expect(sepaCopy).toMatch(/SEPA/i)
    expect(genericCopy).not.toMatch(/SEPA|mandat|incasso/i)
  }
})

test('refreshes a missing or stale CSRF cookie on native browser payment confirm and retry (#102)', async () => {
  const origin = 'https://native-payment.example.invalid'
  const token = 'scoped-csrf-fixture'
  const nativeAttempt = 'abcdef1234567890abcdef1234567890'
  const calls: Array<{ path: string, csrf: string }> = []
  const doc = { cookie: 'X-CSRF-Token=stale' }
  const confirmPayment = mock(async () => ({ paymentIntent: { id: 'pi_ioscsrf123' } }))
  const request = mock(async (path: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    const csrf = headers['x-csrf-token'] ?? ''
    calls.push({ path, csrf })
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
