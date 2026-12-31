import type { NativeApi } from '../../resources/functions/native-api'
import type { NativePlacement, NativeReceipt } from '../../resources/lib/native-checkout'
import { expect, test } from 'bun:test'
import { createNativeApi } from '../../resources/functions/native-api'
import { nativeCheckout, nativePlacementFallback, openNativePayment, openReceiptTracking, payNativeOrder } from '../../resources/lib/native-checkout'

const draft = {
  businessSlug: 'a-shop',
  fulfilment: 'delivery' as const,
  deliveryAddressToken: 'verified-address-fixture',
  scheduledFor: '2026-12-01T19:30:00.000Z',
  lines: [{ productId: 3, quantity: 2, modifierIds: [6], notes: 'No onions' }],
}

function bind(send: NativeApi['send'], scope = 'guest:buyer', current = async () => true): NativeApi['bindSession'] {
  return async () => ({ scope, current, send })
}

function hostFixture() {
  const saved = new Map<string, string>()
  return {
    secureStorage: {
      get: (key: string) => saved.get(key),
      set: (key: string, value: string) => saved.set(key, value),
      setIfAbsent(key: string, value: string) {
        if (saved.has(key))
          return false
        saved.set(key, value)
        return true
      },
      delete: (key: string) => saved.delete(key),
    },
    crypto: { randomUUID: async () => '11111111-2222-4333-8444-555555555555' },
  }
}

test('a failed guest security request leaves an unsent order editable and preserves any earlier uncertain attempt', async () => {
  const host = hostFixture()
  const reopen = () => nativeCheckout(createNativeApi(host, 'https://tipami.example'), host, 'a-shop')
  const basket = [{ ...draft.lines[0]!, key: 'pizza', name: 'Pizza', labels: [], unitCents: 900 }]
  const checkout = reopen()
  await checkout.saveBasket(basket)
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  let securityAvailable = false
  let bounded = false
  let attemptedKey = ''
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    calls.push(path)
    if (path === '/api/csrf') {
      bounded = Boolean(init?.signal)
      return securityAvailable
        ? new Response(null, { headers: { 'Set-Cookie': 'X-CSRF-Token=' + 'a'.repeat(64) } })
        : new Response(null, { status: 503 })
    }
    if (path === '/api/orders') {
      attemptedKey = JSON.parse(String(init?.body)).placementKey
      throw new Error('Lost response')
    }
    return new Response(null, { status: securityAvailable ? 503 : 404 })
  }) as typeof fetch
  try {
    const unsent = await checkout.place(draft, 2600).catch(error => error)
    expect(unsent).toMatchObject({ code: 'SECURE_SESSION_UNAVAILABLE', requestSent: false })
    expect(nativePlacementFallback(unsent, await reopen().read())).toBe('native.checkout.not_sent')
    expect(nativePlacementFallback(unsent, null)).toBe('native.checkout.recovery_help')
    expect(calls).toEqual(['/api/csrf'])
    expect(bounded).toBe(true)
    expect(await reopen().read()).toMatchObject({ basket, placement: null, attempt: null })

    securityAvailable = true
    await expect(reopen().place(draft, 2600)).rejects.toThrow('Lost response')
    expect(attemptedKey).toBeTruthy()
    securityAvailable = false
    calls.length = 0
    const uncertain = await reopen().place().catch(error => error)
    expect(uncertain).toMatchObject({ code: 'SECURE_SESSION_UNAVAILABLE', requestSent: false })
    expect(nativePlacementFallback(uncertain, await reopen().read())).toBe('native.checkout.recovery_help')
    expect(calls).toEqual([`/api/checkout/attempts/${attemptedKey}`, '/api/csrf'])
    expect(await reopen().read()).toMatchObject({ basket, placement: { placementKey: attemptedKey }, attempt: null })
  }
  finally {
    globalThis.fetch = originalFetch
  }
})

test('a partial reorder warning belongs to the saved basket, buyer and restaurant', async () => {
  const host = hostFixture()
  const reopen = (scope = 'guest:buyer', slug = 'a-shop') => nativeCheckout({
    origin: 'https://tipami.example',
    bindSession: bind(async () => { throw new Error('No request expected') }, scope),
  }, host, slug)
  const basket = [{ ...draft.lines[0]!, key: 'pizza', name: 'Pizza', labels: [], unitCents: 900 }]
  await reopen().saveBasket(basket, ['Garlic bread'])
  expect((await reopen().read()).reorderUnavailable).toEqual(['Garlic bread'])
  expect((await reopen('guest:another').read()).reorderUnavailable).toBeUndefined()
  expect((await reopen('guest:buyer', 'b-shop').read()).reorderUnavailable).toBeUndefined()

  const entry = await reopen().cartEntry()
  const undo = await entry.remove!()
  expect((await reopen().read()).reorderUnavailable).toBeUndefined()
  expect(await undo!()).toBe(true)
  expect((await reopen().read()).reorderUnavailable).toEqual(['Garlic bread'])
  await reopen().saveBasket(basket)
  expect((await reopen().read()).reorderUnavailable).toBeUndefined()

  await reopen().saveBasket(basket, ['Fries'])
  await reopen().saveGroup({ code: 'my-group', name: 'Sam' })
  expect((await reopen().read()).reorderUnavailable).toBeUndefined()
})

test('a group placed while offline clears its basket on restart and leaves a newer invitation intact', async () => {
  const host = hostFixture()
  const reopen = () => nativeCheckout(createNativeApi(host, 'https://tipami.example'), host, 'a-shop')
  const checkout = reopen()
  const group = { code: 'my-group', name: 'Sam' }
  const basket = [{ ...draft.lines[0]!, key: 'pizza', name: 'Pizza', labels: [], unitCents: 900 }]
  await checkout.saveGroup(group)
  await checkout.saveBasket(basket)
  await reopen().completeGroup('earlier-group')
  expect(await reopen().read()).toMatchObject({ group, basket })
  await reopen().completeGroup(group.code)
  expect(await reopen().read()).toMatchObject({ group: null, basket: [] })
})

test('a lost rescue response reuses the saved attempt after reopening the native place', async () => {
  const host = hostFixture()
  const keys: string[] = []
  let randomCalls = 0
  host.crypto.randomUUID = async () => {
    randomCalls++
    return crypto.randomUUID()
  }
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async (_path, _method, body) => {
      keys.push((body as { attemptKey: string }).attemptKey)
      if (keys.length === 1)
        throw new Error('Lost response')
      return {
        status: 200,
        ok: true,
        body: { data: { reservation: { pickupCode: 'RES-012ABC', pickupDate: '2026-12-04', pickupStart: '17:30', pickupEnd: '19:00' }, quantityRemaining: 0 } },
      }
    }),
  }
  await expect(nativeCheckout(api, host, 'a-shop').reserveRescueBag(10)).rejects.toThrow('Lost response')
  expect(await nativeCheckout(api, host, 'a-shop').reserveRescueBag(10))
    .toMatchObject({ confirmation: { pickupCode: 'RES-012ABC', pickupDate: '2026-12-04', pickupStart: '17:30', pickupEnd: '19:00', quantityRemaining: 0 } })
  expect(keys).toEqual([keys[0], keys[0]])
  expect(randomCalls).toBe(1)
  await nativeCheckout(api, host, 'a-shop').reserveRescueBag(10)
  expect(keys[2]).not.toBe(keys[0])
  expect(randomCalls).toBe(2)
})

test('checkout retries a failed secure session bootstrap without replacing an established buyer', async () => {
  let attempts = 0
  const established = bind(async () => ({ status: 200, ok: true, body: null }))
  const checkout = nativeCheckout({
    origin: 'https://tipami.example',
    bindSession: async () => {
      if (++attempts === 1)
        throw new Error('Could not start the secure session')
      return await established()
    },
  }, hostFixture(), 'a-shop')

  await expect(checkout.read()).rejects.toThrow('Could not start the secure session')
  expect(await checkout.read()).toEqual({ basket: [], placement: null, attempt: null })
  expect(await checkout.read()).toEqual({ basket: [], placement: null, attempt: null })
  expect(attempts).toBe(2)
})

test.each([true, false])('a lost wallet placement response preserves one order with the first lookup available: %s', async (available) => {
  const host = hostFixture()
  const reviewed = { ...draft, walletCreditCents: 600 }
  const receipt = { orderId: 9, trackingToken: 'native-order-fixture', fulfilment: 'delivery' } as NativeReceipt
  let committed: NativePlacement | undefined
  let submissions = 0
  let lookups = 0
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async (path, method, body) => {
      if (path === '/api/orders' && method === 'POST') {
        submissions++
        expect(body).toMatchObject({ ...reviewed, expectedTotalCents: 2600 })
        expect((await nativeCheckout(api, host, 'a-shop').read()).placement).toEqual(body as NativePlacement)
        committed = body as NativePlacement
        throw new Error('Connection closed before the receipt arrived')
      }
      expect(path).toBe('/api/checkout/attempts/' + committed?.placementKey)
      if (++lookups === 1 && !available)
        return { status: 503, ok: false, body: null }
      return { status: 200, ok: true, body: { data: { state: 'order_placed', receipt, failure: null } } }
    }),
  }
  const checkout = nativeCheckout(api, host, 'a-shop')
  if (available) {
    expect(await checkout.place(reviewed, 2600)).toEqual({ receipt, state: 'order_placed' })
  }
  else {
    await expect(checkout.place(reviewed, 2600)).rejects.toThrow('Connection closed')
    const reopened = nativeCheckout(api, host, 'a-shop')
    expect((await reopened.read()).placement).toEqual(committed!)
    expect(await reopened.place()).toEqual({ receipt, state: 'order_placed' })
  }
  expect(await checkout.read()).toEqual({ basket: [], placement: null, attempt: { placementKey: committed!.placementKey, orderId: 9, trackingToken: receipt.trackingToken } })
  expect(submissions).toBe(1)
  expect(lookups).toBe(available ? 1 : 2)
})

test('opening tracking only retires the matching receipt when checkout has already placed another order', async () => {
  const host = hostFixture()
  host.crypto.randomUUID = async () => crypto.randomUUID()
  let nextId = 10
  const placed = new Map<string, NativeReceipt>()
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async (path, method, body) => {
      if (method === 'POST') {
        const orderId = nextId++
        const receipt = { orderId, trackingToken: `native-order-${orderId}`, fulfilment: 'delivery' } as NativeReceipt
        placed.set((body as NativePlacement).placementKey, receipt)
        return { status: 201, ok: true, body: { data: receipt } }
      }
      const receipt = placed.get(path.split('/').pop()!)
      return receipt
        ? { status: 200, ok: true, body: { data: { state: 'payment_intent_created', receipt, failure: null } } }
        : { status: 404, ok: false, body: null }
    }),
  }
  const earlier = nativeCheckout(api, host, 'a-shop')
  const first = await earlier.place(draft, 2600)
  const latest = nativeCheckout(api, host, 'a-shop')
  const second = await latest.place(draft, 2600)
  expect(second).toEqual({ receipt: expect.objectContaining({ orderId: 11 }), state: 'payment_intent_created' })

  await earlier.acknowledgeTrackedReceipt(first.receipt.trackingToken)
  expect((await latest.read()).attempt).toMatchObject({ orderId: 11, trackingToken: second.receipt.trackingToken })
  expect(await latest.status()).toEqual(second)

  // A slow acknowledgement of the second order and a third order placed
  // meanwhile: each change is applied in turn, so the third survives.
  const markerWrite = Promise.withResolvers<void>()
  const acknowledge = Promise.withResolvers<void>()
  const set = host.secureStorage.set
  host.secureStorage.set = async (key, value) => {
    host.secureStorage.set = set
    markerWrite.resolve()
    await acknowledge.promise
    set(key, value)
  }
  const handoff = latest.acknowledgeTrackedReceipt(second.receipt.trackingToken)
  await markerWrite.promise
  const placing = latest.place(draft, 2600)
  acknowledge.resolve()
  const third = await placing
  await handoff
  expect((await latest.read()).attempt).toMatchObject({ orderId: third.receipt.orderId })

  await latest.acknowledgeTrackedReceipt(third.receipt.trackingToken)
  expect((await latest.read()).attempt).toBeNull()
  expect(await latest.status()).toBeNull()
})

test('a lost reply is answered by the attempt: still being written, then placed or refused', async () => {
  const host = hostFixture()
  const receipt = { orderId: 12, trackingToken: 'lost-reply-order', fulfilment: 'delivery' } as NativeReceipt
  const basket = [{ ...draft.lines[0]!, key: 'pizza', name: 'Pizza', labels: [], unitCents: 900 }]
  let views: unknown[] = []
  const requests: string[] = []
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async (path, method = 'GET') => {
      requests.push(method + ' ' + path)
      if (method === 'POST')
        throw new Error('Connection closed before the receipt arrived')
      return { status: 200, ok: true, body: { data: views.shift() } }
    }),
  }
  const checkout = nativeCheckout(api, host, 'a-shop')
  await checkout.saveBasket(basket)

  views = [{ state: 'created', receipt: null, failure: null }, { state: 'succeeded', receipt, failure: null }]
  expect(await checkout.place(draft, 2600)).toEqual({ receipt, state: 'succeeded' })
  expect(requests).toHaveLength(3)
  expect(await checkout.read()).toMatchObject({ basket: [], placement: null, attempt: { orderId: 12 } })

  await checkout.acknowledgeTrackedReceipt(receipt.trackingToken)
  await checkout.saveBasket(basket)
  views = [{ state: 'failed', receipt: null, failure: { code: 'kitchen_paused', message: 'The kitchen paused orders.' } }]
  await expect(checkout.place(draft, 2600)).rejects.toMatchObject({ message: 'The kitchen paused orders.', code: 'kitchen_paused' })
  expect(await checkout.read()).toMatchObject({ basket, placement: null, attempt: null })
})

test('a conflicting order attempt survives reopening and checks the original receipt before another submission', async () => {
  const host = hostFixture()
  const receipt = { orderId: 11, trackingToken: 'original-attempt', fulfilment: 'delivery' } as NativeReceipt
  const requests: string[] = []
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async (path, method = 'GET') => {
      requests.push(method + ' ' + path)
      return method === 'POST'
        ? { status: 409, ok: false, body: { code: 'order_attempt_conflict', message: 'Check the original order.' } }
        : { status: 200, ok: true, body: { data: { state: 'succeeded', receipt, failure: null } } }
    }),
  }
  const checkout = nativeCheckout(api, host, 'a-shop')
  await expect(checkout.place(draft, 2600)).rejects.toThrow('Check the original order.')
  const reopened = nativeCheckout(api, host, 'a-shop')
  const { placement } = await reopened.read()
  expect(placement).toMatchObject({ ...draft, expectedTotalCents: 2600 })
  expect(await reopened.place()).toEqual({ receipt, state: 'succeeded' })
  expect(requests).toEqual(['POST /api/orders', 'GET /api/checkout/attempts/' + placement?.placementKey])
})

test('loads a fresh quote when the API rejects a changed total without losing the basket', async () => {
  const host = hostFixture()
  const reviewed = { totalCents: 2900 }
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async path => path === '/api/orders/quote'
      ? { status: 200, ok: true, body: { data: reviewed } }
      : { status: 422, ok: false, body: { message: 'Review the new total.' } }),
  }
  const checkout = nativeCheckout(api, host, 'a-shop')
  const basket = [{ ...draft.lines[0]!, key: 'line', labels: ['Extra topping'], name: 'Lunch', unitCents: 1000 }]
  await checkout.saveBasket(basket)

  await expect(checkout.place(draft, 2600)).rejects.toThrow('Review the new total.')
  expect(await checkout.read()).toEqual({ basket, placement: null, attempt: null })
  expect(await checkout.quote(draft)).toMatchObject(reviewed)
})

test.each([true, false])('a previous checkout stays isolated when the buyer changes during submission: %s', async (duringSubmission) => {
  const host = hostFixture()
  let currentScope = 'session:first'
  let submissions = 0
  let lookups = 0
  const api = {
    origin: 'https://tipami.example',
    bindSession: async () => {
      const scope = currentScope
      return {
        scope,
        current: async () => scope === currentScope,
        send: async (_path, method) => {
          if (scope !== currentScope)
            throw new Error('Your session changed')
          if (method !== 'POST') {
            lookups++
            return { status: 503, ok: false, body: null }
          }
          submissions++
          if (duringSubmission)
            currentScope = 'session:second'
          throw new Error('Connection closed')
        },
      }
    },
  }
  const first = nativeCheckout(api, host, 'a-shop')
  await expect(first.place(draft, 2600)).rejects.toThrow('Connection closed')
  currentScope = 'session:second'
  await expect(first.place()).rejects.toThrow('Your session changed')
  const second = nativeCheckout(api, host, 'a-shop')
  expect(await second.read()).toEqual({ basket: [], placement: null, attempt: null })
  expect(submissions).toBe(1)
  expect(lookups).toBe(duringSubmission ? 0 : 1)
  currentScope = 'session:first'
  expect((await first.read()).placement).toMatchObject({ ...draft, expectedTotalCents: 2600 })
})

test('opaque native sign-ins preserve the basket across relaunch and isolate an account change', async () => {
  const host = hostFixture()
  const api = createNativeApi(host)
  const token = 'a'.repeat(40)
  const basket = [{ ...draft.lines[0]!, key: 'line', labels: [], name: 'Lunch', unitCents: 1000 }]

  await api.saveToken(token)
  const session = await api.bindSession()
  expect(session.scope).toMatch(/^session:sha256:[a-f\d]{64}$/)
  expect(session.scope).not.toContain(token)
  const firstCheckout = nativeCheckout(api, host, 'a-shop')
  await firstCheckout.saveBasket(basket)

  const reopened = createNativeApi(host)
  expect((await reopened.bindSession()).scope).toBe(session.scope)
  expect((await nativeCheckout(reopened, host, 'a-shop').read()).basket).toEqual(basket)

  await reopened.saveToken('b'.repeat(40))
  expect(await session.current()).toBe(false)
  await expect(firstCheckout.send('/api/addresses')).rejects.toThrow('Your session changed')
  expect((await nativeCheckout(reopened, host, 'a-shop').read()).basket).toEqual([])

  await reopened.saveToken('legacy-secret:encrypted-id')
  expect((await reopened.bindSession()).scope).toBe('session:encrypted-id')
})

test('native sign-in reports a secure storage write that did not persist', async () => {
  const host = hostFixture()
  const api = createNativeApi({ ...host, secureStorage: { ...host.secureStorage, set: () => false } })
  await expect(api.saveToken('a'.repeat(40))).rejects.toThrow('Could not save your sign-in securely')
  expect(await api.readToken()).toBe('')
})

test('the native app checks payment with the server after the system browser returns', async () => {
  const path = '/payment/native#grant.' + 'a'.repeat(43)
  const calls: string[] = []
  const api = {
    origin: 'https://tipami.example',
    current: async () => true,
    async send(url: string, method?: string) {
      expect([url, method]).toEqual(['/api/payment/9/native', 'POST'])
      calls.push('status')
      return { status: 200, ok: true, body: { data: calls.length === 1 ? { state: 'payment', path } : { state: 'complete' } } }
    },
  }
  const browser = {
    async open(url: string, options: unknown) {
      calls.push('browser')
      expect(url).toBe(api.origin + '/nl' + path)
      expect(options).toEqual({ mode: 'auth', callbackScheme: 'tipami' })
      return { cancelled: true }
    },
  }
  expect(await openNativePayment(api, browser, 9, 'nl')).toEqual({ state: 'complete' })
  expect(calls).toEqual(['status', 'browser', 'status'])
})

test('native payment never opens an old buyer’s delayed browser grant', async () => {
  const grant = Promise.withResolvers<{ status: number, ok: boolean, body: { data: { state: string, path: string } } }>()
  let current = true
  let opened = false
  const payment = openNativePayment({
    origin: 'https://tipami.example',
    send: () => grant.promise,
    current: async () => current,
  }, {
    async open() {
      opened = true
      return { cancelled: false }
    },
  }, 9)
  current = false
  grant.resolve({ status: 200, ok: true, body: { data: { state: 'payment', path: '/payment/native#grant.' + 'a'.repeat(43) } } })
  await expect(payment).rejects.toThrow('Your session changed')
  expect(opened).toBe(false)
})

test.each(['returned error', 'rejected call'])('a browser %s does not hide a payment the server has already verified', async (failure) => {
  const grant = { state: 'payment', path: '/payment/native#grant.' + 'a'.repeat(43) }
  let state: Record<string, string> = grant
  const api = {
    origin: 'https://tipami.example',
    current: async () => true,
    send: async () => ({ status: 200, ok: true, body: { data: state } }),
  }
  const browser = {
    async open() {
      if (failure === 'rejected call')
        throw new Error('Browser session ended')
      return { cancelled: false, error: 'Browser session ended' }
    },
  }

  await expect(openNativePayment(api, browser, 9)).rejects.toThrow('Secure payment could not open')
  expect(await openNativePayment(api, {
    async open() {
      state = { state: 'complete' }
      return await browser.open()
    },
  }, 9)).toEqual({ state: 'complete' })
})

test('a browser return cannot refresh an old buyer’s receipt after the active session changes', async () => {
  let current = true
  let checks = 0
  const result = openNativePayment({
    origin: 'https://tipami.example',
    current: async () => current,
    async send() {
      checks++
      return { status: 200, ok: true, body: { data: { state: 'payment', path: '/payment/native#grant.' + 'a'.repeat(43) } } }
    },
  }, {
    async open() {
      current = false
      return { cancelled: false }
    },
  }, 9)
  await expect(result).rejects.toThrow('Your session changed')
  expect(checks).toBe(1)
})

test('receipt tracking opens each consecutive pickup order and recovers from stalls, errors, and session changes', async () => {
  let disappear: (() => void) | undefined
  function onDisappear(callback: () => void) {
    expect(disappear).toBeUndefined()
    disappear = callback
    return () => { disappear = undefined }
  }
  const opened: string[] = []
  const orders = [
    { orderId: 101, trackingToken: 'pickup-en-token' },
    { orderId: 102, trackingToken: 'pickup-de-token' },
    { orderId: 103, trackingToken: 'pickup-nl-token' },
  ]

  for (const order of orders) {
    const res = await openReceiptTracking({
      onDisappear,
      order,
      currentSession: async () => true,
      isCurrentOrder: () => true,
      open: async path => { opened.push(path); disappear?.() },
      timeoutMs: 100,
    })
    expect(res).toEqual({ ok: true, path: `/track?code=${order.trackingToken}&checkout=1` })
  }
  expect(opened).toEqual([
    '/track?code=pickup-en-token&checkout=1',
    '/track?code=pickup-de-token&checkout=1',
    '/track?code=pickup-nl-token&checkout=1',
  ])

  // Stalled session check times out cleanly instead of hanging forever.
  const stalledSession = await openReceiptTracking({
    onDisappear,
    order: orders[2],
    currentSession: () => new Promise<boolean>(() => {}),
    isCurrentOrder: () => true,
    open: () => { throw new Error('must not open') },
    timeoutMs: 15,
  })
  expect(stalledSession).toEqual({ ok: false, reason: 'timeout' })

  // Stalled navigation call times out cleanly and can be retried.
  let navAttempts = 0
  const stalledNav = await openReceiptTracking({
    onDisappear,
    order: orders[2],
    currentSession: async () => true,
    isCurrentOrder: () => true,
    open: () => {
      navAttempts++
      return new Promise<void>(() => {})
    },
    timeoutMs: 15,
  })
  expect(stalledNav).toEqual({ ok: false, reason: 'timeout' })
  expect(navAttempts).toBe(1)

  // Async rejection or error-object return from navigation is captured for retry.
  const rejectedNav = await openReceiptTracking({
    onDisappear,
    order: orders[2],
    currentSession: async () => true,
    isCurrentOrder: () => true,
    open: async () => { throw new Error('Route transition failed') },
    timeoutMs: 100,
  })
  expect(rejectedNav.ok).toBe(false)
  if (!rejectedNav.ok)
    expect(rejectedNav.reason).toBe('navigation_failed')

  const errorResultNav = await openReceiptTracking({
    onDisappear,
    order: orders[2],
    currentSession: async () => true,
    isCurrentOrder: () => true,
    open: async () => ({ error: 'Navigator busy' }),
    timeoutMs: 100,
  })
  expect(errorResultNav.ok).toBe(false)
  if (!errorResultNav.ok)
    expect(errorResultNav.reason).toBe('navigation_failed')

  // Session change and missing token report actionable reasons instead of silently no-oping.
  expect(await openReceiptTracking({
    onDisappear,
    order: orders[2],
    currentSession: async () => false,
    isCurrentOrder: () => true,
    open: () => { throw new Error('must not open') },
    timeoutMs: 100,
  })).toEqual({ ok: false, reason: 'session_changed' })

  expect(await openReceiptTracking({
    onDisappear,
    order: { orderId: 104, trackingToken: '   ' },
    currentSession: async () => true,
    isCurrentOrder: () => true,
    open: () => { throw new Error('must not open') },
    timeoutMs: 100,
  })).toEqual({ ok: false, reason: 'missing_token' })

  // Stale receipt exits quietly without navigating.
  expect(await openReceiptTracking({
    onDisappear,
    order: orders[0],
    currentSession: async () => true,
    isCurrentOrder: () => false,
    open: () => { throw new Error('must not open') },
    timeoutMs: 100,
  })).toEqual({ ok: false, reason: 'stale' })

  expect(disappear).toBeUndefined()
  expect(await openReceiptTracking({
    onDisappear,
    order: orders[2],
    currentSession: async () => true,
    isCurrentOrder: () => true,
    open: async () => '',
    timeoutMs: 15,
  })).toEqual({ ok: false, reason: 'receipt_visible' })
  expect(disappear).toBeUndefined()

  // Immediate retry succeeds after earlier failures.
  const retryPaths: string[] = []
  expect(await openReceiptTracking({
    onDisappear,
    order: orders[2],
    currentSession: async () => true,
    isCurrentOrder: () => true,
    open: path => { retryPaths.push(path); disappear?.() },
    timeoutMs: 100,
  })).toEqual({ ok: true, path: '/track?code=pickup-nl-token&checkout=1' })
  expect(retryPaths).toEqual(['/track?code=pickup-nl-token&checkout=1'])
})

test('payNativeOrder falls back to the hosted browser when PaymentSheet throws or fails and checks session on return', async () => {
  const grantPath = '/payment/native#sheetfallback.' + 'a'.repeat(43)
  let serverState: { state: 'payment', path: string } | { state: 'complete' } = { state: 'payment', path: grantPath }
  let browserOpened = 0
  let current = true

  const api = {
    origin: 'https://tipami.example',
    current: async () => current,
    async send(path: string) {
      if (path === '/api/orders/42/native-sheet')
        return { status: 200, ok: true, body: { data: { clientSecret: 'pi_test_secret_1', publishableKey: 'pk_test_1' } } }
      return { status: 200, ok: true, body: { data: serverState } }
    },
  }
  const browser = {
    async open(url: string) {
      browserOpened++
      expect(url).toBe(`https://tipami.example/de${grantPath}`)
      serverState = { state: 'complete' }
      return { cancelled: false }
    },
  }

  // Throwing PaymentSheet bridge falls back seamlessly to browser checkout.
  expect(await payNativeOrder(api, {
    payments: { presentPaymentSheet: async () => { throw new Error('Apple Pay unavailable in simulator') } },
    browser,
  }, 42, 'de')).toEqual({ state: 'complete' })
  expect(browserOpened).toBe(1)

  // Failed PaymentSheet presentation also falls back to browser checkout.
  serverState = { state: 'payment', path: grantPath }
  expect(await payNativeOrder(api, {
    payments: { presentPaymentSheet: async () => ({ status: 'failed' }) },
    browser,
  }, 42, 'de')).toEqual({ state: 'complete' })
  expect(browserOpened).toBe(2)

  // Cancelled PaymentSheet refreshes verified server state without opening the browser.
  serverState = { state: 'payment', path: grantPath }
  expect(await payNativeOrder(api, {
    payments: { presentPaymentSheet: async () => ({ status: 'cancelled' }) },
    browser,
  }, 42, 'de')).toEqual({ state: 'payment', path: grantPath })
  expect(browserOpened).toBe(2)

  // Completed PaymentSheet refreshes verified server state directly.
  expect(await payNativeOrder(api, {
    payments: {
      presentPaymentSheet: async () => {
        serverState = { state: 'complete' }
        return { status: 'completed' }
      },
    },
    browser,
  }, 42, 'de')).toEqual({ state: 'complete' })
  expect(browserOpened).toBe(2)

  // Session change during PaymentSheet presentation is rejected before touching receipt state.
  await expect(payNativeOrder(api, {
    payments: {
      presentPaymentSheet: async () => {
        current = false
        return { status: 'completed' }
      },
    },
    browser,
  }, 42, 'de')).rejects.toThrow('Your session changed')
  expect(browserOpened).toBe(2)
})

test('signed-in iOS writes pair the URLSession cookie with its CSRF header before sending once', async () => {
  const token = 'c'.repeat(64)
  const calls: string[] = []
  let available = true
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      calls.push(path)
      if (path === '/api/csrf')
        return available ? new Response(null, { status: 204, headers: { 'Set-Cookie': 'X-CSRF-Token=' + token + '; Path=/' } }) : new Response(null, { status: 503 })
      return Response.json({
        authorization: request.headers.get('authorization'),
        cookie: request.headers.get('cookie'),
        csrf: request.headers.get('x-csrf-token'),
      })
    },
  })
  try {
    const api = createNativeApi({
      platform: 'ios',
      secureStorage: { get: key => key === 'tipami.visitor' ? 'a'.repeat(32) : 'buyer-token' },
    }, server.url.origin)
    await api.send('/api/me')
    const result = await api.send('/api/referrals/code', 'POST', { currency: 'eur' })
    expect(result.body).toEqual({ authorization: 'Bearer buyer-token', cookie: 'X-CSRF-Token=' + token, csrf: token })
    available = false
    await expect(api.send('/api/logout', 'POST')).rejects.toMatchObject({ requestSent: false })
    expect(calls).toEqual(['/api/me', '/api/csrf', '/api/referrals/code', '/api/csrf'])
  }
  finally {
    server.stop(true)
  }
})

test('two restaurants saving at once keep both baskets in the buyer’s Carts index', async () => {
  const host = hostFixture()
  const api = { origin: 'https://tipami.example', bindSession: bind(async () => { throw new Error('No request expected') }) }
  const basket = [{ ...draft.lines[0]!, key: 'pizza', name: 'Pizza', labels: [], unitCents: 900 }]
  const first = nativeCheckout(api, host, 'a-shop')
  const second = nativeCheckout(api, host, 'another-shop')
  const indexKey = 'tipami.carts.index:https://tipami.example:guest:buyer'
  const writing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const set = host.secureStorage.set
  host.secureStorage.set = async (key, value) => {
    if (key === indexKey) {
      host.secureStorage.set = set
      writing.resolve()
      await release.promise
    }
    set(key, value)
  }
  const firstSave = first.saveBasket(basket)
  await writing.promise
  const secondSave = second.saveBasket(basket)
  // Allow the second screen to reach storage while the bridge holds the first write.
  await Bun.sleep(0)
  release.resolve()
  await Promise.all([firstSave, secondSave])
  const index = () => JSON.parse(host.secureStorage.get(indexKey)!).map((row: { slug: string }) => row.slug).sort()
  expect(index()).toEqual(['a-shop', 'another-shop'])
  const entry = await first.cartEntry()
  const undo = await entry.remove!()
  expect(index()).toEqual(['another-shop'])
  expect(await undo!()).toBe(true)
  expect(index()).toEqual(['a-shop', 'another-shop'])
})

test('removing a draft during checkout preparation stops the stale submission', async () => {
  const host = hostFixture()
  let posts = 0
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async () => {
      posts++
      return { ok: false, status: 422, body: null }
    }),
  }
  const first = nativeCheckout(api, host, 'a-shop')
  await first.saveBasket([{ ...draft.lines[0]!, key: 'pizza', name: 'Pizza', labels: [], unitCents: 900 }])
  const entry = await nativeCheckout(api, host, 'a-shop').cartEntry()
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<string>()
  host.crypto.randomUUID = () => {
    started.resolve()
    return resume.promise
  }
  const placing = first.place(draft, 2600)
  await started.promise
  const undo = await entry.remove!()
  resume.resolve(crypto.randomUUID())
  await expect(placing).rejects.toThrow('basket changed')
  expect(posts).toBe(0)
  expect((await first.read()).basket).toEqual([])
  expect(await undo!()).toBe(true)
  expect((await first.read()).basket).toHaveLength(1)
})

test('new drafts at other restaurants cannot evict the link to an untracked receipt', async () => {
  const host = hostFixture()
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async () => ({ status: 201, ok: true, body: { data: { orderId: 42, trackingToken: 'still-needed' } } })),
  }
  const checkout = nativeCheckout(api, host, 'a-shop')
  await checkout.place(draft, 2600)
  const basket = [{ ...draft.lines[0]!, key: 'pizza', name: 'Pizza', labels: [], unitCents: 900 }]
  for (let i = 0; i < 21; i++)
    await nativeCheckout(api, host, 'shop-' + i).saveBasket(basket)
  const index = () => JSON.parse(host.secureStorage.get('tipami.carts.index:https://tipami.example:guest:buyer')!).map((entry: { slug: string }) => entry.slug)
  expect(index()).toContain('a-shop')
  expect(index()).not.toContain('shop-0')
  await checkout.acknowledgeTrackedReceipt('still-needed')
  expect(index()).not.toContain('a-shop')
  expect(index()).toHaveLength(20)
})

test('quote retries once on transient 502/504 without retrying 503 or stale sessions (#160)', async () => {
  const host = hostFixture()
  let quote504Attempts = 0
  const recoveredApi = {
    origin: 'https://tipami.example',
    bindSession: bind(async (path, method) => {
      expect(method).toBe('POST')
      expect(path).toBe('/api/orders/quote')
      if (++quote504Attempts === 1)
        return { status: 504, ok: false, body: null }
      return { status: 200, ok: true, body: { data: { totalCents: 1850 } } }
    }),
  }
  expect(await nativeCheckout(recoveredApi, host, 'a-shop').quote(draft)).toMatchObject({ totalCents: 1850 })
  expect(quote504Attempts).toBe(2)

  let quote503Attempts = 0
  const outageApi = {
    origin: 'https://tipami.example',
    bindSession: bind(async () => {
      quote503Attempts++
      return { status: 503, ok: false, body: { message: 'Temporarily unavailable.' } }
    }),
  }
  await expect(nativeCheckout(outageApi, host, 'a-shop').quote(draft)).rejects.toThrow('Temporarily unavailable.')
  expect(quote503Attempts).toBe(1)

  let switchedAttempts = 0
  let active = true
  const switchedApi = {
    origin: 'https://tipami.example',
    bindSession: async () => ({
      scope: 'guest:buyer',
      current: async () => active,
      send: async () => {
        switchedAttempts++
        active = false
        return { status: 502, ok: false, body: null }
      },
    }),
  }
  await expect(nativeCheckout(switchedApi, host, 'a-shop').quote(draft)).rejects.toThrow('Your session changed')
  expect(switchedAttempts).toBe(1)
})
