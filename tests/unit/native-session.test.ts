import { expect, mock, spyOn, test } from 'bun:test'
import { createNativeApi } from '../../resources/functions/native-api'

test('concurrent native sessions bind to the same secure guest value and sign-out invalidates it', async () => {
  const keychain = new Map<string, string>()
  const bothReadEmpty = Promise.withResolvers<void>()
  let generated = 0
  const secureStorage = {
    get: (key: string) => keychain.get(key) ?? null,
    set: (key: string, value: string) => { keychain.set(key, value) },
    setIfAbsent: mock(async (key: string, value: string) => {
      if (keychain.has(key))
        return false
      keychain.set(key, value)
      return true
    }),
    delete: (key: string) => { keychain.delete(key) },
  }
  const host = { secureStorage, crypto: {
    async randomUUID() {
      const value = crypto.randomUUID()
      if (++generated === 2)
        bothReadEmpty.resolve()
      await bothReadEmpty.promise
      return value
    },
  } }
  const origin = 'https://native-guest.example.invalid'
  const home = createNativeApi(host, origin)
  const checkout = createNativeApi(host, origin)
  const [first, second] = await Promise.all([home.bindSession(), checkout.bindSession()])

  expect(first.scope).toBe(second.scope)
  expect(secureStorage.setIfAbsent).toHaveBeenCalledTimes(2)
  expect(first.scope).toBe(`guest:${keychain.get('tipami.visitor')}`)
  const relaunched = createNativeApi(host, origin)
  expect((await relaunched.bindSession()).scope).toBe(first.scope)
  expect(generated).toBe(2)

  await checkout.clearToken()
  expect(await first.current()).toBe(false)
  expect(await second.current()).toBe(false)
  expect((await relaunched.bindSession()).scope).not.toBe(first.scope)
})

test('native builds without atomic insertion can read a saved guest but cannot create one', async () => {
  const set = mock(() => {})
  const readOptions = { secureStorage: { get: (key: string) => key === 'tipami.visitor' ? 'existingguestfixture' : null, set } }
  expect((await createNativeApi(readOptions).bindSession()).scope).toBe('guest:existingguestfixture')

  const freshOptions = { secureStorage: { get: () => null, set }, crypto: { randomUUID: async () => crypto.randomUUID() } }
  await expect(createNativeApi(freshOptions).bindSession()).rejects.toMatchObject({ code: 'SECURE_SESSION_UNAVAILABLE' })
  expect(set).not.toHaveBeenCalled()
})

test('a native request started by the previous buyer after sign-out never reaches the network', async () => {
  const origin = 'https://native-buyer.example.invalid'
  const store = new Map([['tipami.visitor', 'originalguestfixture']])
  const host = {
    crypto: { randomUUID: async () => crypto.randomUUID() },
    secureStorage: {
      get: (key: string) => store.get(key),
      set: (key: string, value: string) => store.set(key, value),
      setIfAbsent: (key: string, value: string) => {
        if (store.has(key))
          return false
        store.set(key, value)
        return true
      },
      delete: (key: string) => store.delete(key),
    },
  }
  const orders = createNativeApi(host, origin)
  const account = createNativeApi(host, origin)
  await account.saveToken('fixture:previous-buyer')
  const previous = await orders.bindSession()
  await account.clearToken()
  const replacement = await account.bindSession()

  const network = spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [] }))
  try {
    await expect(previous.send('/api/orders/mine')).rejects.toMatchObject({
      message: expect.stringContaining('Your session changed'),
      code: 'SESSION_CHANGED',
    })
    expect(network).not.toHaveBeenCalled()
    expect(await replacement.send('/api/orders/mine')).toMatchObject({ ok: true, body: { data: [] } })
    expect(network.mock.calls.map(([url, options]) => ({ url, headers: options?.headers }))).toEqual([{
      url: `${origin}/api/orders/mine`,
      headers: expect.objectContaining({ 'X-Visitor': replacement.scope.slice('guest:'.length) }),
    }])
    expect(new Headers(network.mock.calls[0]?.[1]?.headers).has('Authorization')).toBe(false)
  }
  finally {
    network.mockRestore()
  }
})

test('a transient secureStorage read failure during boundSend refuses to touch the network and reports SECURE_SESSION_UNAVAILABLE', async () => {
  const origin = 'https://native-storage.example.invalid'
  const store = new Map([
    [`tipami.session:${origin}`, 'fixture:courier-token'],
    ['tipami.visitor', 'originalguestfixture'],
  ])
  let failRead = false
  const host = {
    secureStorage: {
      get(key: string) {
        if (failRead)
          throw new Error('Keychain temporarily unavailable')
        return store.get(key) ?? null
      },
    },
  }
  const bound = await createNativeApi(host, origin).bindSession()
  const network = spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }))
  try {
    failRead = true
    await expect(bound.send('/api/courier/stops/775/start', 'POST', {})).rejects.toMatchObject({
      code: 'SECURE_SESSION_UNAVAILABLE',
    })
    expect(network).not.toHaveBeenCalled()
    failRead = false
    expect(await bound.send('/api/courier/stops/775/start', 'POST', {})).toMatchObject({ ok: true })
    expect(network).toHaveBeenCalledTimes(1)
  }
  finally {
    network.mockRestore()
  }
})

test('authenticates the native shell from its secure store and removes the old WebView bearer', async () => {
  const origin = 'https://native-session.example.invalid'
  const browser = new Map([['tipami.auth', 'legacy-demo-token']])
  const keychain = new Map<string, string>()
  const secureStorage = {
    get: mock(async (key: string) => keychain.get(key) ?? null),
    set: mock(async (key: string, value: string) => { keychain.set(key, value) }),
    delete: mock(async (key: string) => { keychain.delete(key) }),
  }
  const request = mock(async () => new Response(null, { status: 204 }))
  const global = globalThis
  const previous = Object.getOwnPropertyDescriptors(global)
  const host = Object.assign(new EventTarget(), { craft: {
    platform: 'ios',
    capabilities: { secureStorage: true },
    secureStorage: undefined as typeof secureStorage | undefined,
  } })
  Object.defineProperties(global, {
    window: { configurable: true, value: host },
    location: { configurable: true, value: { origin } },
    localStorage: { configurable: true, value: {
      getItem: (key: string) => browser.get(key) ?? null,
      setItem: (key: string, value: string) => browser.set(key, value),
      removeItem: (key: string) => browser.delete(key),
    } },
    fetch: { configurable: true, value: request },
  })

  try {
    const session = await import('../../resources/functions/session')
    session.resetNativeSessionForTests()
    const key = `tipami.session:${origin}`
    expect(await session.loadAuthToken()).toBe('')
    expect(browser.get('tipami.auth')).toBe('legacy-demo-token')
    expect(keychain.size).toBe(0)

    host.craft.secureStorage = secureStorage
    secureStorage.set.mockImplementationOnce(async () => {})
    expect(await session.loadAuthToken()).toBe('')
    expect(browser.get('tipami.auth')).toBe('legacy-demo-token')
    expect(keychain.size).toBe(0)
    secureStorage.set.mockClear()
    await Promise.all([session.apiGet('/api/me'), session.apiGet('/api/orders/mine')])
    expect(secureStorage.set).toHaveBeenCalledTimes(1)
    expect(keychain.get(key)).toBe('legacy-demo-token')
    expect(browser.has('tipami.auth')).toBe(false)
    expect(browser.has('secure_' + key)).toBe(false)
    expect(request).toHaveBeenCalledWith('/api/me', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer legacy-demo-token' }),
    }))

    secureStorage.set.mockImplementationOnce(async () => {})
    await expect(session.setAuthToken('unsaved-demo-token')).rejects.toThrow('Native session could not be saved')
    expect(session.authToken()).toBe('legacy-demo-token')

    await session.setAuthToken('replacement-demo-token')
    expect(session.authToken()).toBe('replacement-demo-token')
    expect(keychain.get(key)).toBe('replacement-demo-token')
    await session.clearAuthToken()
    expect(session.authToken()).toBe('')
    expect(secureStorage.delete).toHaveBeenCalledWith(key)
    expect(keychain.has(key)).toBe(false)
  }
  finally {
    for (const name of ['window', 'location', 'localStorage', 'fetch'] as const) {
      const descriptor = previous[name]
      if (descriptor)
        Object.defineProperty(global, name, descriptor)
      else
        Reflect.deleteProperty(global, name)
    }
  }
})

test('idempotent GET reads and /api/csrf retry once on transient 502/504 without retrying 503, POST, or stale sessions (#160)', async () => {
  const origin = 'https://native-gateway.example.invalid'
  const store = new Map([
    [`tipami.session:${origin}`, 'fixture:buyer-a'],
    ['tipami.visitor', 'originalguestfixture'],
  ])
  const host = {
    platform: 'ios',
    secureStorage: {
      get: (key: string) => store.get(key) ?? null,
      set: (key: string, value: string) => store.set(key, value),
      delete: (key: string) => store.delete(key),
    },
  }
  const api = createNativeApi(host, origin)
  const bound = await api.bindSession()
  const calls: string[] = []
  let accountAttempts = 0
  let publicAttempts = 0
  let csrfAttempts = 0
  let postAttempts = 0
  let serviceUnavailableAttempts = 0
  let switchedAttempts = 0

  const network = spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push(`${method} ${url.slice(origin.length)}`)

    if (url.endsWith('/api/account')) {
      return ++accountAttempts === 1
        ? new Response(null, { status: 502 })
        : Response.json({ data: { signedIn: true } })
    }
    if (url.endsWith('/api/businesses?lat=51.25')) {
      return ++publicAttempts === 1
        ? new Response(null, { status: 504 })
        : Response.json({ data: [{ slug: 'nonna-pia' }] })
    }
    if (url.endsWith('/api/csrf')) {
      if (++csrfAttempts === 1)
        return new Response(null, { status: 504 })
      return new Response(null, {
        status: 204,
        headers: { 'Set-Cookie': `X-CSRF-Token=${'a'.repeat(32)}; Path=/; SameSite=Lax` },
      })
    }
    if (url.endsWith('/api/orders/1/ping') && method === 'POST') {
      postAttempts++
      return new Response(null, { status: 502 })
    }
    if (url.endsWith('/api/businesses/outage')) {
      serviceUnavailableAttempts++
      return new Response(null, { status: 503 })
    }
    if (url.endsWith('/api/me')) {
      switchedAttempts++
      store.set(`tipami.session:${origin}`, 'fixture:buyer-b')
      return new Response(null, { status: 502 })
    }
    return Response.json({ ok: true })
  })

  try {
    expect(await bound.send('/api/account')).toMatchObject({ ok: true, status: 200, body: { data: { signedIn: true } } })
    expect(accountAttempts).toBe(2)

    expect(await api.browseBusinesses('lat=51.25')).toMatchObject({ ok: true, status: 200, body: { data: [{ slug: 'nonna-pia' }] } })
    expect(publicAttempts).toBe(2)

    // POST never retries on 502, while its preceding /api/csrf GET recovers from a single 504.
    expect(await bound.send('/api/orders/1/ping', 'POST', { ok: true })).toMatchObject({ ok: false, status: 502 })
    expect(csrfAttempts).toBe(2)
    expect(postAttempts).toBe(1)

    // 503 does not retry so explicit maintenance/retry screens still appear on the first failure.
    expect(await bound.send('/api/businesses/outage')).toMatchObject({ ok: false, status: 503 })
    expect(serviceUnavailableAttempts).toBe(1)

    // A session change during backoff aborts the retry before hitting the network again.
    await expect(bound.send('/api/me')).rejects.toMatchObject({ code: 'SESSION_CHANGED' })
    expect(switchedAttempts).toBe(1)
  }
  finally {
    network.mockRestore()
  }
})
