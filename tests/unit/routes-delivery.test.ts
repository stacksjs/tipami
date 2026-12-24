import { describe, expect, spyOn, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { resolve } from 'node:path'
import { fcm } from '@stacksjs/push'
import { route } from '@stacksjs/router'
import { compileNativeBundle } from '@stacksjs/stx/native'
import type { NativeCraft } from '@stacksjs/stx/native'
import { mountNativeScreen, status as nativeStatus, type NativeNode, waitFor as waitForNative } from '@stacksjs/stx/native/testing'
import { translateFor } from '../../app/Actions/Locale/translate'
import SendCourierOfferPush from '../../app/Jobs/SendCourierOfferPush'
import { assertDatabaseCount, assertDatabaseHas, factory } from '../support/database'
import { nativeCourierLocation, runNativeCourierLocation, stopNativeCourierLocationBeforeSignOut } from '../../resources/functions/native-courier-location'
import { nativeCourierOffers } from '../../resources/functions/native-courier-offers'
import { routeHarness } from '../support/route-harness'

/** Couriers, dispatch, handovers and live tracking through the router. */

const { database, get, post, seedShop, signIn, courierDeliveryFixture, deliveryWithCourier, roadDelivery } = routeHarness()

describe('couriers and deliveries over HTTP', () => {
  test('a courier can rotate or revoke their own offer device and a revoked registration cannot resume', async () => {
    const email = 'offer-device@example.invalid'
    const owner = { authorization: `Bearer ${await signIn(['courier'], email)}` }
    const ownerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!.id
    const [courierId] = database.seed('couriers', [factory.courier({ user_id: ownerId })])
    const outsider = { authorization: `Bearer ${await signIn(['courier'])}` }
    const path = `/courier/${courierId}/offer-notifications`
    const registration = { deviceId: crypto.randomUUID(), token: 'first-offer-device-token', locale: 'de' }
    expect((await post(path, registration)).status).toBe(401)
    expect((await post(path, registration, outsider)).status).toBe(403)
    expect((await post(path, registration, owner)).status).toBe(200)
    expect((await post(path, registration, owner)).status).toBe(200)
    assertDatabaseCount('push_devices', 1)
    assertDatabaseHas('push_devices', { uuid: registration.deviceId, user_id: ownerId, courier_id: courierId, token: registration.token, locale: 'de', active: 1 })

    const rotated = { ...registration, token: 'updated-offer-device-token' }
    expect((await post(path, rotated, owner)).status).toBe(200)
    assertDatabaseHas('push_devices', { uuid: registration.deviceId, token: rotated.token, active: 1 })
    expect((await post('/push/register', { platform: 'android', token: rotated.token })).status).toBe(422)

    expect((await post(`${path}/unsubscribe`, registration, outsider)).status).toBe(403)
    expect((await post(`${path}/unsubscribe`, registration, owner)).status).toBe(200)
    expect((await post(`${path}/unsubscribe`, registration, owner)).status).toBe(200)
    expect((await post(path, rotated, owner)).status).toBe(409)
    assertDatabaseHas('push_devices', { uuid: registration.deviceId, courier_id: courierId, active: 0 })

    const cancelled = { ...registration, deviceId: crypto.randomUUID() }
    expect((await post(`${path}/unsubscribe`, cancelled, owner)).status).toBe(200)
    expect((await post(path, cancelled, owner)).status).toBe(409)
  })

  test('only the assigned courier can start Stripe onboarding, and operations can read its private status', async () => {
    const owner = await signIn(['courier'], 'connect-courier@example.invalid')
    const operator = await signIn(['admin'], 'connect-operator@example.invalid')
    const user = database.connection().query<{ id: number }, []>(
      "SELECT id FROM users WHERE email = 'connect-courier@example.invalid'",
    ).get()!
    const [courierId, otherId] = database.seed('couriers', [factory.courier({ user_id: user.id }), factory.courier()])
    const ownerHeaders = { authorization: `Bearer ${owner}` }
    const operatorHeaders = { authorization: `Bearer ${operator}` }
    const target = `/courier/${courierId}/connect`
    expect((await get(target)).status).toBe(401)
    expect((await post(`/courier/${otherId}/connect`, { country: 'DE' }, ownerHeaders)).status).toBe(403)
    expect((await post(target, { country: 'DE' }, operatorHeaders)).status).toBe(403)
    const status = await route.handleRequest(new Request(`http://localhost${target}`, { headers: operatorHeaders }))
    expect(status.status).toBe(200)
    expect(status.headers.get('cache-control')).toBe('private, no-store')
  })

  test('dispatch queues an expiring FCM notification for the assigned courier and retires rejected tokens', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
    const messages: Array<{ token: string, data: Record<string, string>, notification: { title: string, body: string }, android: { ttl: string } }> = []
    const invalidToken = 'unregistered-courier-device'
    const fetch = spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) === 'https://oauth2.googleapis.com/token')
        return Response.json({ access_token: 'simulated-provider-access-token', expires_in: 3600 })
      expect(String(url)).toBe('https://fcm.googleapis.com/v1/projects/tipami-test/messages:send')
      const { message } = JSON.parse(String(init?.body))
      messages.push(message)
      if (message.token === invalidToken)
        return Response.json({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 })
      return Response.json({ name: 'projects/tipami-test/messages/1' })
    })
    fcm.configure({ projectId: 'tipami-test', serviceAccount: { clientEmail: 'push@example.invalid', privateKey } })
    try {
      const { courierId, token, orderId } = await courierDeliveryFixture()
      const headers = { authorization: `Bearer ${token}` }
      const path = `/courier/${courierId}/offer-notifications`
      const registration = { deviceId: crypto.randomUUID(), token: 'active-courier-device', locale: 'de' }
      const invalid = { ...registration, deviceId: crypto.randomUUID(), token: invalidToken }
      expect((await get(path, headers)).body.data.configured).toBe(true)
      expect((await post(path, registration, headers)).status).toBe(200)
      expect((await post(path, invalid, headers)).status).toBe(200)

      const otherEmail = 'unassigned-courier@example.invalid'
      const otherToken = await signIn(['courier'], otherEmail)
      const otherUser = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(otherEmail)!
      const [unassignedId] = database.seed('couriers', [factory.courier({ user_id: otherUser.id })])
      expect((await post(`/courier/${unassignedId}/offer-notifications`, {
        ...registration, deviceId: crypto.randomUUID(), token: 'unassigned-courier-device',
      }, { authorization: `Bearer ${otherToken}` })).status).toBe(200)

      const offer = database.connection().query<{ id: number, expires_at: number }, [number]>('SELECT id, expires_at FROM delivery_offers WHERE order_id = ?').get(orderId)!
      expect(database.connection().query<{ queue: string }, []>("SELECT queue FROM jobs WHERE payload LIKE '%SendCourierOfferPush%'").all()).toEqual([{ queue: 'delivery-offers' }])
      await SendCourierOfferPush.handle!({ offerId: offer.id })
      expect(messages.map(message => message.token).sort()).toEqual([registration.token, invalidToken])
      const message = messages.find(message => message.token === registration.token)!
      expect(message.data).toEqual({ offerId: String(offer.id), courierId: String(courierId), expiresAt: String(offer.expires_at), category: 'courier_offer' })
      expect(message.notification).toEqual({ title: translateFor('courier.offer_title', 'de'), body: translateFor('native.courier.alerts_open', 'de') })
      expect(Number.parseInt(message.android.ttl)).toBeGreaterThan(0)
      expect(Number.parseInt(message.android.ttl)).toBeLessThanOrEqual(60)
      assertDatabaseHas('push_devices', { uuid: invalid.deviceId, active: 0 })
      expect((await post(path, invalid, headers)).status).toBe(409)
      expect((await post(path, { ...invalid, token: 'rotated-valid-courier-device' }, headers)).status).toBe(200)
      assertDatabaseHas('push_devices', { uuid: invalid.deviceId, active: 1 })

      database.connection().query('UPDATE delivery_offers SET expires_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), offer.id)
      await SendCourierOfferPush.handle!({ offerId: offer.id })
      expect(messages).toHaveLength(2)
    }
    finally {
      fcm.resetConfiguration()
      fcm.clearAccessTokens()
      fetch.mockRestore()
    }
  })

  test('native courier waits for permission, rotates the same enrollment and revokes it before switching accounts', async () => {
    const { courierId, token } = await courierDeliveryFixture()
    const headers = { authorization: `Bearer ${token}` }
    const storage = new Map<string, unknown>()
    let permission = 'denied'
    let registrations = 0
    let issuedToken = 'native-first-courier-token'
    const host = {
      platform: 'android',
      capabilities: { storageSetIfAbsent: true, storageCompareAndSet: true },
      crypto: { randomUUID: async () => crypto.randomUUID() },
      snapshots: { get: () => 'nl' },
      storage: {
        get: async (key: string) => storage.get(key) ?? null,
        async setIfAbsent(key: string, value: unknown) {
          if (storage.has(key))
            return false
          storage.set(key, value)
          return true
        },
        async compareAndSet(key: string, previous: unknown, value: unknown) {
          if (JSON.stringify(storage.get(key)) !== JSON.stringify(previous))
            return false
          storage.set(key, value)
          return true
        },
      },
      push: {
        getPermissionStatus: async () => permission,
        requestPermission: async () => permission,
        async register() {
          registrations++
          return issuedToken
        },
      },
    } as unknown as NativeCraft
    const courier = {
      scope: 'session:courier',
      current: async () => true,
      async send(path: string, _method?: string, body?: unknown) {
        const result = await post(path.replace(/^\/api/, ''), body, headers)
        return { ...result, ok: result.status === 200 }
      },
    }
    const alerts = nativeCourierOffers(host, 'https://tipami.example.invalid')
    expect(await alerts.enable(courierId, courier)).toBe(false)
    expect(registrations).toBe(0)
    expect(await alerts.read()).toBeNull()

    permission = 'granted'
    expect(await alerts.enable(courierId, courier)).toBe(true)
    const entry = await alerts.read()
    expect(entry && entry.phase).toBe('enabled')
    if (!entry)
      throw new Error('Missing device enrollment')
    assertDatabaseHas('push_devices', { uuid: entry.id, courier_id: courierId, token: issuedToken, locale: 'nl', active: 1 })
    const other = { ...courier, scope: 'session:unrelated' }
    await alerts.disable(other)
    expect(await alerts.read()).toEqual(entry)
    issuedToken = 'native-rotated-courier-token'
    await alerts.refresh(courier, issuedToken)
    assertDatabaseHas('push_devices', { uuid: entry.id, token: issuedToken, active: 1 })
    expect(JSON.stringify([...storage.values()])).not.toContain(issuedToken)

    const finishSignOut = await alerts.beforeSignOut(courier)
    assertDatabaseHas('push_devices', { uuid: entry.id, token: `revoked:${entry.id}`, active: 0 })
    await expect(alerts.enable(courierId, courier)).rejects.toThrow('Your session changed')
    await finishSignOut()
    expect(await alerts.read()).toBe(false)
  })

  test('an iOS courier phone signed out offline turns its alerts off and hands its token to the next courier', async () => {
    const { courierId, token } = await courierDeliveryFixture()
    const otherEmail = 'next-ios-courier@example.invalid'
    const otherToken = await signIn(['courier'], otherEmail)
    const otherUser = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(otherEmail)!
    const [otherCourierId] = database.seed('couriers', [factory.courier({ user_id: otherUser.id })])
    const storage = new Map<string, unknown>()
    const pushToken = 'a'.repeat(64)
    const host = {
      platform: 'ios',
      capabilities: { storageSetIfAbsent: true, storageCompareAndSet: true },
      crypto: { randomUUID: async () => crypto.randomUUID() },
      snapshots: { get: () => 'en' },
      storage: {
        get: async (key: string) => storage.get(key) ?? null,
        async setIfAbsent(key: string, value: unknown) {
          if (storage.has(key))
            return false
          storage.set(key, value)
          return true
        },
        async compareAndSet(key: string, previous: unknown, value: unknown) {
          if (JSON.stringify(storage.get(key)) !== JSON.stringify(previous))
            return false
          storage.set(key, value)
          return true
        },
      },
      push: {
        getPermissionStatus: async () => 'granted',
        requestPermission: async () => 'granted',
        register: async () => pushToken,
      },
    } as unknown as NativeCraft
    let online = true
    const as = (scope: string, bearer: string) => ({
      scope,
      current: async () => true,
      async send(path: string, _method?: string, body?: unknown) {
        if (!online)
          throw new Error('Offline')
        const result = await post(path.replace(/^\/api/, ''), body, { authorization: `Bearer ${bearer}` })
        return { ...result, ok: result.status === 200 }
      },
    })
    const first = as('session:first', token)
    const next = as('session:next', otherToken)
    const alerts = nativeCourierOffers(host, 'https://tipami.example.invalid')

    expect(alerts.supported).toBe(true)
    expect(await alerts.enable(courierId, first)).toBe(true)
    const entry = await alerts.read()
    if (!entry || entry.phase === 'signing-out')
      throw new Error('Missing device enrollment')
    assertDatabaseHas('push_devices', { uuid: entry.id, courier_id: courierId, platform: 'ios', token: pushToken, active: 1 })
    expect(await alerts.signOutDevice(first)).toBe(entry.id)

    // Signed out with no signal: the unsubscribe never arrived.
    online = false
    await expect(alerts.beforeSignOut(first)).rejects.toThrow()
    expect(await alerts.read()).toMatchObject({ id: entry.id, phase: 'stopping' })
    online = true

    // The next courier on this phone: the stale subscription is revoked by its
    // device ID, and the same push token moves to the new enrollment.
    expect(await alerts.enable(otherCourierId!, next)).toBe(true)
    assertDatabaseHas('push_devices', { uuid: entry.id, active: 0, token: `revoked:${entry.id}` })
    const second = await alerts.read()
    if (!second || second.phase === 'signing-out')
      throw new Error('Missing second enrollment')
    assertDatabaseHas('push_devices', { uuid: second.id, courier_id: otherCourierId, platform: 'ios', token: pushToken, active: 1 })

    // A guest session settles a stopping entry the same way.
    online = false
    await expect(alerts.disable(next)).rejects.toThrow()
    online = true
    await alerts.settle(as('guest:visitor', otherToken))
    expect(await alerts.read()).toBe(false)
    assertDatabaseHas('push_devices', { uuid: second.id, active: 0 })

    // /logout names the device; the server revokes it only for its own user.
    const { forgetSignedOutDevice } = await import('../../app/Actions/Account/sign-out-device')
    const third = crypto.randomUUID()
    expect((await post(`/courier/${courierId}/offer-notifications`, { deviceId: third, token: 'b'.repeat(64), platform: 'ios' }, { authorization: `Bearer ${token}` })).status).toBe(200)
    await forgetSignedOutDevice(otherUser.id, { get: () => third })
    assertDatabaseHas('push_devices', { uuid: third, active: 1 })
    const firstUser = database.connection().query<{ user_id: number }, [string]>('SELECT user_id FROM push_devices WHERE uuid = ?').get(third)!
    await forgetSignedOutDevice(firstUser.user_id, { get: () => third })
    assertDatabaseHas('push_devices', { uuid: third, active: 0 })
  })

  test('PIN handover is private to the buyer during the active drop-off', async () => {
    const { orderId, headers, pickup, dropoff, courierPath, trackingPath } = await deliveryWithCourier()
    const guest = { 'x-visitor': 'pinbuyer123456789012345' }
    const [buyer] = database.seed('customers', [{ name: 'Buyer', email: `visitor-${guest['x-visitor']}@demo.tipami.invalid`, avatar: '' }])
    database.connection().run("UPDATE orders SET customer_id = ?, dropoff_pin_code = '0123' WHERE id = ?", [buyer!, orderId])
    const read = async (identity = {}) => (await get(trackingPath, identity)).body.data
    expect((await read(guest)).dropoffPinCode).toBeUndefined()
    for (const step of [`${pickup}/start`, `${pickup}/complete`, `${dropoff}/start`])
      expect((await post(step, {}, headers)).status).toBe(200)
    expect((await read(guest)).dropoffPinCode).toBe('0123')
    for (const identity of [{}, headers, { 'x-visitor': 'anotherbuyer1234567890' }])
      expect((await read(identity)).dropoffPinCode).toBeUndefined()
    const email = 'pinowner@example.invalid'
    const account = { authorization: `Bearer ${await signIn([], email)}` }
    database.connection().run('UPDATE customers SET user_id = (SELECT id FROM users WHERE email = ?) WHERE id = ?', [email, buyer!])
    expect((await read(guest)).dropoffPinCode).toBeUndefined()
    expect((await read(account)).dropoffPinCode).toBe('0123')
    const run = (await get(courierPath, headers)).body.data.current
    expect(run).toMatchObject({ dropoffPinRequired: true, dropoffOption: 'hand' })
    expect(run.dropoffPinCode).toBeUndefined()
    for (const pin of ['01a23', '9999']) {
      const rejected = await post(`${dropoff}/complete`, { pin }, headers)
      expect(rejected.status).toBe(422)
      expect(rejected.body.code).toBe('handover_pin_invalid')
    }
    expect((await post(`${dropoff}/complete`, { pin: '0123' }, headers)).status).toBe(200)
    expect((await read(account)).dropoffPinCode).toBeUndefined()
  })

  test('only verified support can rotate a locked restaurant handover once per incident', async () => {
    const { businessId } = seedShop({ self_delivery: 1 })
    const admin = { authorization: `Bearer ${await signIn(['admin'], 'recovery@tipami.test')}` }
    const guest = { 'x-visitor': 'restaurantpinbuyer1234' }
    const [buyer] = database.seed('customers', [{ name: 'Buyer', email: `visitor-${guest['x-visitor']}@demo.tipami.invalid`, avatar: '' }])
    const code = '1234567890abcdef12345678'
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), tracking_token: code, business_id: businessId, customer_id: buyer,
      status: 'OUT_FOR_DELIVERY', order_type: 'DELIVERY', currency: 'eur', total_amount: 9000,
      dropoff_pin_code: '0345', dropoff_pin_failures: 5,
    }])
    const path = `/admin/restaurant-handovers/${orderId}/recover`
    const decision = { confirmation: 'buyer_and_restaurant_verified', round: 1 }
    const queue = async () => (await get('/admin/delivery-issues', admin)).body.handovers
    const count = async () => (await get('/admin/marketplace-overview', admin)).body.data.deliveryIssues
    expect(await count()).toBe(1)
    expect(await queue()).toEqual([{ orderId, businessName: expect.any(String), round: 1 }])
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    expect((await get('/admin/delivery-issues', demo)).body.canRecover).toBe(false)
    expect((await post(path, decision, demo)).status).toBe(403)
    for (const role of ['customer', 'merchant', 'courier']) {
      const credentials = { authorization: `Bearer ${await signIn([role])}` }
      expect((await post(path, decision, credentials)).status).toBe(403)
    }
    expect((await post(path, { round: 1 }, admin)).status).toBe(422)
    expect((await post(path, { ...decision, round: 2 }, admin)).status).toBe(409)
    const attempts = await Promise.all([post(path, decision, admin), post(path, decision, admin)])
    expect(attempts.map(result => result.status).sort()).toEqual([200, 409])
    expect(attempts.find(result => result.status === 200)?.body.data).toEqual({ ok: true })
    expect(await queue()).toEqual([])
    expect(await count()).toBe(0)
    const receipt = `/orders/track/${code}`
    expect((await get(receipt)).body.data.dropoffPinCode).toBeUndefined()
    const replacement = (await get(receipt, guest)).body.data.dropoffPinCode
    expect(replacement).toMatch(/^\d{4}$/)
    expect(replacement).not.toBe('0345')
    assertDatabaseHas('orders', { id: orderId, status: 'OUT_FOR_DELIVERY', dropoff_pin_failures: 0 })
    const connection = database.connection()
    expect(connection.query('SELECT users.email, r.round, r.confirmation, r.created_at FROM handover_recoveries r JOIN users ON users.id = r.user_id WHERE r.order_id = ?').get(orderId!))
      .toEqual({ email: 'recovery@tipami.test', round: 1, confirmation: decision.confirmation, created_at: expect.any(String) })
    connection.run('UPDATE orders SET dropoff_pin_failures = 5 WHERE id = ?', [orderId!])
    expect(await queue()).toMatchObject([{ orderId, round: 2 }])
    expect((await post(path, decision, admin)).status).toBe(409)
    connection.run('UPDATE orders SET merchant_delivery = 0 WHERE id = ?', [orderId!])
    expect((await post(path, { ...decision, round: 2 }, admin)).status).toBe(409)
    connection.run("UPDATE orders SET merchant_delivery = 1, status = 'DELIVERED' WHERE id = ?", [orderId!])
    expect((await post(path, { ...decision, round: 2 }, admin)).status).toBe(409)
    expect(await queue()).toEqual([])
    assertDatabaseCount('handover_recoveries', 1)
  })

  test('PIN handover locks on the fifth mismatch and never completes or pays the courier', async () => {
    const { headers, orderId, pickup, dropoff, courierPath } = await deliveryWithCourier()
    database.connection().run("UPDATE orders SET dropoff_pin_code = '0791' WHERE id = ?", [orderId])
    for (const step of [`${pickup}/start`, `${pickup}/complete`, `${dropoff}/start`])
      expect((await post(step, {}, headers)).status).toBe(200)
    const attempts = await Promise.all(Array.from({ length: 5 }, () => post(`${dropoff}/complete`, { pin: '0000' }, headers)))
    expect(attempts.every(result => result.status === 422)).toBe(true)
    expect(attempts.filter(result => result.body.code === 'handover_pin_invalid')).toHaveLength(4)
    expect(attempts.filter(result => result.body.code === 'handover_pin_locked')).toHaveLength(1)
    const blocked = await post(`${dropoff}/complete`, { pin: '0791' }, headers)
    expect(blocked.status).toBe(422)
    expect(blocked.body.code).toBe('handover_pin_locked')
    assertDatabaseHas('orders', { id: orderId, dropoff_pin_failures: 5 })
    expect((await get(courierPath, headers)).body.data).toMatchObject({
      current: { type: 'dropoff', dropoffPinRequired: true },
      earnings: { deliveries: 0 },
    })
  })

  test('native courier goes online, accepts an offer, and completes both stops through the router', async () => {
    const { courierId, trackingToken, token, orderId } = await courierDeliveryFixture('offline')
    database.connection().run("UPDATE orders SET dropoff_pin_code = '0428' WHERE id = ?", [orderId!])
    const origin = 'https://tipami.example.invalid'
    const sessionKey = `tipami.session:${origin}`
    const credentials: Record<string, string> = { [sessionKey]: token, 'tipami.visitor': 'nativecouriertest1289' }
    const directions: string[] = []
    let rejectVehicleSave = true
    let locationJournal: unknown = null
    let locationAllowed = false
    let offersJournal: unknown = null
    const announced: string[] = []
    let consoleReads = 0
    let tickConsole: (() => void) | undefined
    const pollHandle = -5_000
    const compiled = await compileNativeBundle({
      screens: { Courier: resolve('resources/native/Courier.stx') },
      initialScreen: 'Courier',
      root: process.cwd(),
      minify: true,
    })
    const screen = mountNativeScreen(compiled.code, 'Courier', {
      appURL: origin,
      apiBase: origin,
      platform: 'android',
      sessionTokenKey: sessionKey,
      secureStorage: credentials,
      craft: {
        linking: {
          async openURL(url: string) {
            directions.push(url)
            return true
          },
        },
        accessibility: { async announce(text: string) { announced.push(text) } },
      },
      globals: {
        setInterval(callback: () => void, delay: number) {
          if (delay !== 5_000)
            return setInterval(callback, delay)
          tickConsole = callback
          return pollHandle
        },
        clearInterval(handle: ReturnType<typeof setInterval> | number) {
          if (handle === pollHandle)
            tickConsole = undefined
          else
            clearInterval(handle)
        },
        setTimeout(callback: () => void, delay: number) {
          if (delay !== 5_000)
            return setTimeout(callback, delay)
          tickConsole = () => {
            tickConsole = undefined
            callback()
          }
          return pollHandle
        },
        clearTimeout(handle: ReturnType<typeof setTimeout> | number) {
          if (handle === pollHandle)
            tickConsole = undefined
          else
            clearTimeout(handle)
        },
      },
      capabilities: ['crypto', 'geolocation', 'locationRecordingOwnership', 'locationRecordingIntentIdentity', 'storageCompareAndSet', 'storageSetIfAbsent', 'push'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return credentials[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return crypto.randomUUID()
        if (module === 'Push' && method === 'getPermissionStatus')
          return 'notDetermined'
        if (module === 'Push' && method === 'requestPermission')
          return 'granted'
        if (module === 'Push' && method === 'register')
          return 'compiled-screen-courier-token'
        if (module === 'Storage' && String(args[0]).startsWith('tipami.courier.offers:')) {
          if (method === 'get')
            return offersJournal
          if (method === 'setIfAbsent') {
            expect(offersJournal).toBeNull()
            offersJournal = args[1]
            return true
          }
          if (method === 'compareAndSet') {
            expect(args[1]).toEqual(offersJournal)
            offersJournal = args[2]
            return true
          }
        }
        if (module === 'Storage' && method === 'get')
          return locationJournal
        if (module === 'Storage' && method === 'setIfAbsent') {
          expect(locationJournal).toBeNull()
          locationJournal = args[1]
          return true
        }
        if (module === 'Storage' && method === 'compareAndSet') {
          expect(args[1]).toEqual(locationJournal)
          locationJournal = args[2]
          return true
        }
        if (module === 'Location' && method === 'startRecording') {
          if (!locationAllowed)
            throw Object.assign(new Error('Location is not allowed'), { code: 'PERMISSION_DENIED' })
          return { id: (args[0] as { recordingId: string }).recordingId, active: true }
        }
        if (module === 'Location' && method === 'stopRecording')
          return { id: (args[0] as { expectedId: string }).expectedId, active: false }
      },
      async api(path, init) {
        if (path === `/api/courier/${courierId}/vehicle` && rejectVehicleSave) {
          rejectVehicleSave = false
          return nativeStatus(503)
        }
        if (path === `/api/courier/${courierId}/console`)
          consoleReads++
        if (init.method === 'GET' && path === `/api/courier/${courierId}/offer-notifications`)
          return nativeStatus(200, { data: { configured: true } })
        const result = await route.handleRequest(new Request(
          `http://localhost${path.replace(/^\/api(?=\/)/, '')}`,
          { method: init.method, body: init.body, headers: init.headers },
        ))
        if (path === '/api/csrf')
          return nativeStatus(result.status, null, Object.fromEntries(result.headers))
        return nativeStatus(result.status, await result.json())
      },
    })

    function buttonText(node: NativeNode | string): string {
      if (typeof node === 'string')
        return node
      return node.props.text ?? node.children.map(buttonText).join('')
    }

    async function tap(id: string, title: string) {
      await screen.waitFor(() => {
        const button = screen.byTestID(id)
        return Boolean(button && !button.props.disabled && buttonText(button) === title)
      }, title, 4_000)
      const button = screen.byTestID(id)!
      if (id === 'native-courier-location-toggle')
        expect(button.props.accessibilityLabel).toBe(title)
      screen.press(button)
    }

    try {
      await tap('native-courier-offer-alerts', translateFor('native.courier.alerts_enable', 'en'))
      await screen.waitFor(() => screen.texts().includes(translateFor('native.courier.alerts_enabled', 'en')), 'courier offer notifications enabled')
      assertDatabaseHas('push_devices', { courier_id: courierId, token: 'compiled-screen-courier-token', active: 1 })
      await tap('native-courier-offer-alerts', translateFor('native.courier.alerts_disable', 'en'))
      await screen.waitFor(() => screen.texts().includes(translateFor('native.courier.alerts_intro', 'en')), 'courier offer notifications disabled')
      assertDatabaseHas('push_devices', { courier_id: courierId, active: 0 })
      await tap('native-courier-vehicle-bicycle', 'Bicycle')
      await tap('native-courier-vehicle-save', 'Save vehicle')
      await screen.waitFor(() => screen.texts().includes('Could not save the vehicle. Try again.'), 'failed vehicle update')
      expect(screen.texts()).not.toContain('Vehicle saved.')
      await tap('native-courier-vehicle-save', 'Save vehicle')
      await screen.waitFor(() => screen.texts().includes('Vehicle saved.'), 'saved bicycle')
      expect(screen.byTestID('native-courier-vehicle-save')).toBeFalsy()
      assertDatabaseHas('couriers', { id: courierId, vehicle_type: 'bicycle' })
      await tap('native-courier-shift', 'Go online')
      await screen.waitFor(() => screen.texts().includes('Online and accepting offers'), 'online shift')
      await screen.settle()
      const beforeBackground = consoleReads
      screen.background()
      await screen.settle()
      expect(consoleReads).toBe(beforeBackground)
      screen.resume()
      await screen.waitFor(() => consoleReads === beforeBackground + 1, 'foreground console refreshes without waiting for the poll', 1_500)
      await screen.settle()
      const beforeHidden = consoleReads
      screen.disappear()
      screen.background()
      screen.resume()
      await screen.settle()
      expect(consoleReads).toBe(beforeHidden)
      expect(tickConsole).toBeUndefined()
      screen.appear()
      await screen.waitFor(() => consoleReads === beforeHidden + 1, 'visible console refreshes when opened again')
      await tap('native-courier-accept', 'Accept')
      await screen.waitFor(() => screen.texts().includes('12 Main Street'), 'assigned drop-off')
      await tap('native-courier-vehicle-motor', 'Motor vehicle')
      await tap('native-courier-vehicle-save', 'Save vehicle')
      await screen.waitFor(() => screen.texts().includes('Vehicle saved.'), 'saved motor vehicle')
      assertDatabaseHas('couriers', { id: courierId, vehicle_type: 'motor_vehicle' })
      await tap('native-courier-directions', 'Directions')
      await screen.waitFor(() => directions.length === 1, 'open pickup directions')
      expect(new URL(directions[0]!).searchParams.get('travelmode')).toBe('bicycling')
      await tap('native-courier-location-toggle', 'Share position')
      await screen.waitFor(() => screen.texts().includes('Allow location access to share your position.'), 'Location permission denied')
      locationAllowed = true
      await tap('native-courier-location-toggle', 'Share position')
      await screen.waitFor(() => screen.texts().includes('Stop sharing'), 'Location sharing started')
      locationJournal = (locationJournal as { phase: string }[]).map(entry => ({ ...entry, phase: 'stopped' }))
      const interruption = translateFor('native.courier.location_interrupted', 'en')
      expect(tickConsole).toBeDefined()
      tickConsole?.()
      await screen.waitFor(() => screen.texts().includes(interruption) && screen.texts().includes('Share position'),
        'The open screen reports the interrupted recording', 7_500)
      await tap('native-courier-location-toggle', 'Share position')
      await tap('native-courier-location-toggle', 'Stop sharing')
      await screen.waitFor(() => screen.texts().includes('Share position'), 'The courier stopped sharing')
      expect(screen.texts()).not.toContain(interruption)
      await tap('native-courier-advance', 'On my way')
      await tap('native-courier-advance', 'Picked it up')
      await tap('native-courier-advance', 'On my way')
      const input = () => screen.byTestID('native-courier-pin')
      await screen.waitFor(() => Boolean(input()), 'PIN required at handover')
      await screen.settle()
      const row = screen.all().find(node => node.children.includes(input()!))
      expect(row?.style.flexDirection).toBe('row')
      let action = screen.byTestID('native-courier-advance')
      while (action && action !== row)
        action = screen.all().find(node => node.children.includes(action!))
      expect(action === row).toBe(true)
      screen.type(input()!, '042')
      expect(screen.byTestID('native-courier-advance')?.props.disabled).toBe(true)
      screen.type(input()!, '0429')
      await tap('native-courier-advance', 'Handed it over')
      await screen.waitFor(() => screen.texts().includes(translateFor('courier.pin_invalid', 'en')), 'incorrect PIN')
      await screen.settle()
      screen.type(input()!, '0428')
      screen.disappear()
      screen.appear()
      await screen.settle()
      expect(screen.byTestID('native-courier-advance')?.props.disabled).toBe(true)
      screen.type(input()!, '0428')
      await tap('native-courier-advance', 'Handed it over')
      await screen.waitFor(() => screen.texts().includes('1 completed delivery'), 'completed courier run', 4_000)

      expect(announced.filter(text => text === translateFor('courier.pin_hint', 'en'))).toHaveLength(1)
      expect(announced).toContain(translateFor('courier.pin_invalid', 'en'))
      expect(announced).toContain('Delivered')
      expect(announced.join(' ')).not.toContain('0428')
      expect((await get(`/orders/track/${trackingToken}`)).body.data.status).toBe('DELIVERED')
      const console = (await get(`/courier/${courierId}/console`, { authorization: `Bearer ${token}` })).body.data
      expect(console).toMatchObject({ current: null, remaining: [], earnings: { deliveries: 1 } })
      expect(screen.texts()).toContain('€4.50')
      expect(screen.mutationErrors).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native courier recordings replay once after a lost reply and stay with their courier after sign-out', async () => {
    const { headers, courierId, pickup, routeId } = await deliveryWithCourier()
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    const otherToken = await signIn(['courier'], 'other-native-courier@example.invalid')
    const otherUser = database.connection().query<{ id: number }, []>("SELECT id FROM users WHERE email = 'other-native-courier@example.invalid'").get()!
    database.seed('couriers', [factory.courier({ user_id: otherUser.id })])

    const origin = 'https://tipami.example.invalid'
    const keychain = new Map<string, unknown>()
    const fixes: Array<{ latitude: number, longitude: number, timestamp: number }> = []
    const archived: string[] = []
    let activeRecording = ''
    let appState = 'background'
    let onState = (_state: string) => {}
    let locationAllowed = false
    let online = false
    let loseReply = true
    let otherResolved = false
    const attempts: string[] = []
    let identity = { authorization: headers.authorization, scope: 'session:original' }
    const host = {
      platform: 'android',
      capabilities: { locationRecordingOwnership: true, locationRecordingIntentIdentity: true, storageCompareAndSet: true, storageSetIfAbsent: true },
      crypto: { randomUUID: async () => crypto.randomUUID() },
      storage: {
        get: async (key: string) => keychain.get(key) ?? null,
        setIfAbsent: async (key: string, value: unknown) => {
          if (keychain.has(key))
            return false
          keychain.set(key, value)
          return true
        },
        compareAndSet: async (key: string, before: unknown, value: unknown) => {
          if (!keychain.has(key) || keychain.get(key) !== before)
            return false
          keychain.set(key, value)
          return true
        },
      },
      lifecycle: {
        getState: () => appState,
        onStateChange(callback: typeof onState) {
          onState = callback
          return () => { onState = () => {} }
        },
      },
      location: {
        async startRecording({ recordingId }: { recordingId: string }) {
          if (!locationAllowed)
            throw Object.assign(new Error('Location is not allowed'), { code: 'PERMISSION_DENIED' })
          activeRecording = recordingId
          return { id: recordingId, active: true }
        },
        async stopRecording({ expectedId }: { expectedId: string }) {
          expect(expectedId).toBe(activeRecording)
          activeRecording = ''
          return { id: expectedId, active: false }
        },
        async getRecordingState({ expectedId }: { expectedId: string }) {
          return { id: expectedId, active: expectedId === activeRecording }
        },
        async readRecording({ expectedId }: { expectedId: string }) {
          expect(expectedId).toBeTruthy()
          return [...fixes]
        },
        async acknowledgeRecording({ expectedId }: { expectedId: string }) {
          expect(activeRecording).toBe('')
          archived.push(expectedId)
          return true
        },
      },
    } as unknown as NativeCraft
    const api = {
      origin,
      async bindSession() {
        const bound = identity
        return {
          scope: bound.scope,
          current: async () => identity === bound,
          async send(path: string, method = 'GET', body?: unknown) {
            if (!online)
              throw new Error('Offline')
            const result = await route.handleRequest(new Request('http://localhost' + path.replace(/^\/api/, ''), {
              method,
              headers: { Authorization: bound.authorization, 'Content-Type': 'application/json' },
              body: body === undefined ? undefined : JSON.stringify(body),
            }))
            if (path === '/api/me' && bound.scope === 'session:other')
              otherResolved = true
            if (path.endsWith('/pings')) {
              attempts.push(bound.scope)
              if (loseReply) {
                loseReply = false
                throw new Error('Connection dropped after the server stored the batch')
              }
            }
            return { ok: result.ok, status: result.status, body: await result.json() }
          },
        }
      },
    }
    const journal = nativeCourierLocation(host, origin)
    const stored = database.connection().query<{ recorded_at: string }, [number, number]>(
      'SELECT recorded_at FROM courier_pings WHERE courier_id = ? AND delivery_route_id = ? ORDER BY recorded_at',
    )
    const activate = () => {
      appState = 'active'
      onState(appState)
    }
    await expect(journal.start(courierId, await api.bindSession())).rejects.toThrow('Allow location access to share your position.')
    expect(activeRecording).toBe('')
    locationAllowed = true
    await journal.start(courierId, await api.bindSession())
    const id = activeRecording
    const dispose = runNativeCourierLocation(host, api)
    try {
      const timestamp = Date.now()
      fixes.push({ latitude: 34.07, longitude: -118.42, timestamp })
      expect(stored.all(courierId, routeId)).toHaveLength(0)
      online = true
      activate()
      // The runner's launch sync (it uploads in the background too) may still
      // be running, in which case the retry follows the lost reply at once.
      await waitForNative(() => attempts.length >= 1, 'lost reply after upload')
      activate()
      await waitForNative(() => attempts.length === 2, 'retry after lost reply')
      expect(stored.all(courierId, routeId)).toEqual([{ recorded_at: new Date(timestamp).toISOString() }])

      online = false
      fixes.push({ latitude: 34.08, longitude: -118.42, timestamp: timestamp + 1 })
      await stopNativeCourierLocationBeforeSignOut(host, origin)
      expect(activeRecording).toBe('')
      expect(archived).toHaveLength(0)
      identity = { authorization: `Bearer ${otherToken}`, scope: 'session:other' }
      online = true
      activate()
      await waitForNative(() => otherResolved, 'new account resolved')
      expect(archived).toHaveLength(0)

      identity = { authorization: headers.authorization, scope: 'session:relogin' }
      activate()
      await waitForNative(() => archived.includes(id), 'acknowledged the original courier archive')
      expect(attempts).toEqual(['session:original', 'session:original', 'session:relogin'])
      expect(stored.all(courierId, routeId)).toEqual([
        { recorded_at: new Date(timestamp).toISOString() },
        { recorded_at: new Date(timestamp + 1).toISOString() },
      ])

      fixes.length = 0
      await journal.start(courierId, await api.bindSession())
      const interrupted = activeRecording
      expect(interrupted).toBeTruthy()
      fixes.push({ latitude: 34.09, longitude: -118.42, timestamp: timestamp + 2 })
      activeRecording = ''
      await waitForNative(() => archived.includes(interrupted), 'foreground recorder stopped and its saved position was sent', 7_500)
      expect(stored.all(courierId, routeId)).toEqual([
        { recorded_at: new Date(timestamp).toISOString() },
        { recorded_at: new Date(timestamp + 1).toISOString() },
        { recorded_at: new Date(timestamp + 2).toISOString() },
      ])
    }
    finally {
      dispose()
    }
  }, 30_000)

  test('courier vehicle edits apply to the next assignment and preserve active delivery history', async () => {
    const { headers, courierId, courierPath, businessId, pickup, dropoff, routeId } = await deliveryWithCourier('bicycle')
    assertDatabaseHas('delivery_routes', { id: routeId, vehicle_type: 'bicycle' })
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(`/courier/${courierId}/vehicle`, { vehicleType: 'motor_vehicle' }, headers)).status).toBe(200)
    assertDatabaseHas('delivery_routes', { id: routeId, vehicle_type: 'bicycle' })

    const run = (await get(courierPath, headers)).body.data
    expect(run.courier.vehicleType).toBe('motor_vehicle')
    for (const stop of [run.current, ...run.remaining]) {
      expect(new URL(stop.navigationLinks.google).searchParams.get('travelmode')).toBe('bicycling')
      expect(new URL(stop.navigationLinks.apple).searchParams.has('dirflg')).toBeFalse()
    }
    const positions = [{ latitude: 34.02, longitude: -118.49, recordedAt: Date.now() }]
    expect((await post(`/courier/${courierId}/pings`, { positions }, headers)).body.data.accepted).toBe(1)
    assertDatabaseHas('courier_pings', { delivery_route_id: routeId, speed: 3.9 })

    expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)
    expect((await post(dropoff + '/start', {}, headers)).status).toBe(200)
    expect((await post(dropoff + '/complete', {}, headers)).status).toBe(200)
    const [nextOrder] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, status: 'SHIPPED', total_amount: 2000,
      order_type: 'DELIVERY', currency: 'eur', delivery_address: '12 Main Street',
      delivery_latitude: 34.02, delivery_longitude: -118.49,
    }])
    const { dispatchReadyDeliveries } = await import('../../app/Actions/Delivery/dispatch')
    await dispatchReadyDeliveries()
    const { offer } = (await get(courierPath, headers)).body.data
    expect((await post(`/delivery-offers/${offer.id}/respond`, { accept: true }, headers)).status).toBe(200)
    const { current } = (await get(courierPath, headers)).body.data
    expect(current.orderId).toBe(nextOrder)
    expect(new URL(current.navigationLinks.google).searchParams.get('travelmode')).toBe('driving')
    expect(new URL(current.navigationLinks.apple).searchParams.get('dirflg')).toBe('d')
    assertDatabaseHas('delivery_routes', { id: current.routeId, vehicle_type: 'motor_vehicle' })
    assertDatabaseHas('delivery_routes', { id: routeId, vehicle_type: 'bicycle' })
  })

  test('operations releases only an unstarted route and offers the prepared order to a different courier', async () => {
    const { headers, courierId, courierPath, marketId, orderId, pickup, routeId, offerId, trackingPath } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const substitute = { authorization: `Bearer ${await signIn(['courier'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users ORDER BY id DESC LIMIT 1').get()!
    const [substituteId] = database.seed('couriers', [factory.courier({ user_id: userId, name: 'Substitute Courier' })])
    database.seed('courier_markets', [{ courier_id: substituteId, market_id: marketId }])

    const path = `/admin/delivery-assignments/${routeId}/release`
    const reason = 'Courier did not start pickup'
    expect((await get('/admin/courier-coverage', admin)).body.data.assignments).toMatchObject([{ routeId, orderId, marketId }])
    expect((await post(path, { reason })).status).toBe(401)
    expect((await post(path, { reason }, headers)).status).toBe(403)
    expect((await post(path, { reason: '   ' }, admin)).status).toBe(422)

    const [released, duplicate] = await Promise.all([post(path, { reason }, admin), post(path, { reason }, admin)])
    expect([released.status, duplicate.status]).toEqual([200, 200])
    expect((await post(path, { reason: 'Different reason' }, admin)).status).toBe(409)
    assertDatabaseCount('delivery_assignment_releases', 1)
    assertDatabaseCount('delivery_retries', 1)
    assertDatabaseHas('delivery_assignment_releases', { delivery_route_id: routeId, reason, delivery_offer_id: offerId })
    assertDatabaseHas('delivery_routes', { id: routeId, status: 'cancelled', started_at: null })
    assertDatabaseHas('delivery_stops', { delivery_route_id: routeId, type: 'pickup', status: 'skipped' })
    assertDatabaseHas('delivery_stops', { delivery_route_id: routeId, type: 'dropoff', status: 'skipped' })
    assertDatabaseHas('couriers', { id: courierId, status: 'active' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'delivery_fee', party_id: 0, amount_cents: 350 })
    expect((await post(pickup + '/start', {}, headers)).status).toBe(403)
    expect((await post(`/delivery-offers/${offerId}/respond`, { accept: true }, headers)).status).toBe(409)
    expect((await get(courierPath, headers)).body.data).toMatchObject({ current: null, offer: null })
    expect((await get('/admin/courier-coverage', admin)).body.data.assignments).toEqual([])
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ orderId, source: 'assignment', reason, retrying: true }])
    const tracking = await get(trackingPath)
    expect(tracking.body.data).toMatchObject({ status: 'SHIPPED', courier: null, deliveryIssue: 'retrying' })
    expect(JSON.stringify(tracking.body)).not.toContain(reason)

    const { body } = await get(`/courier/${substituteId}/console`, substitute)
    expect((await post(`/delivery-offers/${body.data.offer.id}/respond`, { accept: true }, substitute)).status).toBe(200)
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'SHIPPED', deliveryIssue: null, courier: { name: 'Substitute Courier' } })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'delivery_fee', party_id: substituteId, amount_cents: 350 })
    assertDatabaseCount('ledger_entries', 2)
    assertDatabaseCount('delivery_routes', 2)
  })

  test('an operator release and courier starting pickup cannot both advance the same route', async () => {
    const { headers, pickup, routeId } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const path = `/admin/delivery-assignments/${routeId}/release`
    const [starting, releasing] = await Promise.all([
      post(pickup + '/start', {}, headers),
      post(path, { reason: 'Courier did not start pickup' }, admin),
    ])
    if (starting.status === 200) {
      expect(releasing.status).toBe(409)
      assertDatabaseHas('delivery_routes', { id: routeId, status: 'active' })
      assertDatabaseCount('delivery_assignment_releases', 0)
    }
    else {
      expect([starting.status, releasing.status]).toEqual([403, 200])
      assertDatabaseHas('delivery_routes', { id: routeId, status: 'cancelled', started_at: null })
      assertDatabaseCount('delivery_assignment_releases', 1)
    }
    expect((await get('/admin/courier-coverage', admin)).body.data.assignments).toEqual([])
  })

  test('without another linked courier the release can be reopened by operations', async () => {
    const { headers, courierPath, pickup, routeId, trackingPath } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    expect((await post(`/admin/delivery-assignments/${routeId}/release`, { reason: 'Vehicle unavailable' }, admin)).status).toBe(200)
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'SHIPPED', courier: null, deliveryIssue: 'exhausted' })
    expect((await get(courierPath, headers)).body.data.offer).toBeNull()

    const { body } = await get('/admin/delivery-issues', admin)
    const [issue] = body.data
    expect(issue).toMatchObject({ retrying: true, canReopen: true })
    const pickupId = Number(pickup.split('/').at(-1))
    expect((await post(`/admin/delivery-issues/${pickupId}/retry`, { priorRetryId: issue.retryId, confirmation: 'pickup_ready' }, admin)).status).toBe(200)
    expect((await get(courierPath, headers)).body.data.offer).not.toBeNull()
  })

  test('a courier on the way to a home kitchen is not shown leading there', async () => {
    const { headers, courierId, orderId, pickup, trackingPath } = await deliveryWithCourier()
    const { trackingPosition } = await import('../../app/Actions/Order/api')
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(`/courier/${courierId}/ping`, { latitude: 34.04, longitude: -118.43, heading: 78, accuracy: 20 }, headers)).status).toBe(200)
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ latitude: 34.04, longitude: -118.43 })

    database.connection().query("UPDATE businesses SET type = 'home_kitchen' WHERE id = (SELECT business_id FROM orders WHERE id = ?)").run(orderId)
    const hidden = { latitude: null, longitude: null, heading: null, lastPingAt: null, positionValidForMs: 0 }
    const snapshot = (await get(trackingPath)).body.data
    expect(snapshot.courier).toMatchObject(hidden)
    expect(snapshot.courier.name).toBeTruthy()
    expect(snapshot.roadLeg).toBeNull()
    expect((await trackingPosition(orderId))!.courier).toMatchObject(hidden)

    // Once the food is collected the courier is heading for the buyer.
    database.connection().query("UPDATE delivery_stops SET status = 'completed' WHERE order_id = ? AND type = 'pickup'").run(orderId)
    database.connection().query("UPDATE delivery_stops SET status = 'en_route' WHERE order_id = ? AND type = 'dropoff'").run(orderId)
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ latitude: 34.04, longitude: -118.43 })
  })

  test('streams changes only to the matching tracking code and closes a revoked subscription', async () => {
    const { headers, courierId, orderId, pickup, trackingPath } = await deliveryWithCourier()
    const { publishTrackingChange } = await import('../../app/Actions/Order/tracking-stream')
    const otherCode = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
    const [otherOrder] = database.seed('orders', [{
      uuid: crypto.randomUUID(), tracking_token: otherCode, order_type: 'DELIVERY',
      status: 'PENDING', total_amount: 1000, currency: 'eur',
    }])
    const eventPath = '/orders/tracking/events'
    expect((await get(eventPath)).status).toBe(404)
    expect((await get(eventPath, { 'x-tracking-code': '123456789123456789123456' })).status).toBe(404)

    async function connect(token: string) {
      const response = await route.handleRequest(new Request(`http://localhost${eventPath}`, {
        headers: { 'x-tracking-code': token },
        signal: AbortSignal.timeout(8000),
      })) as Response
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(response.headers.get('cache-control')).toContain('private, no-store')
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(': connected\n\n')
      return reader
    }

    async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
      const chunk = await reader.read()
      return JSON.parse(new TextDecoder().decode(chunk.value).slice('data: '.length))
    }

    const code = trackingPath.split('/').at(-1)!
    const subscribed = await connect(code)
    const unrelated = await connect(otherCode)
    try {
      expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
      expect(await frame(subscribed)).toMatchObject({ channel: `private-order.${orderId}.tracking`, event: 'order:changed' })

      // A ping moves the courier in place: a typed position, not a re-read.
      const position = { latitude: 34.04, longitude: -118.43, heading: 78, accuracy: 20 }
      expect((await post(`/courier/${courierId}/ping`, position, headers)).status).toBe(200)
      const moved = await frame(subscribed)
      expect(moved).toMatchObject({ channel: `private-order.${orderId}.tracking`, event: 'order:position' })
      const snapshot = (await get(trackingPath)).body.data
      expect(snapshot.courier).toMatchObject({
        latitude: position.latitude, longitude: position.longitude, heading: position.heading,
      })
      // The same fields, under the same rule, as the snapshot a page would read.
      const { positionValidForMs, ...courier } = snapshot.courier
      expect(moved.data.courier).toMatchObject(courier)
      expect(moved.data.courier.positionValidForMs).toBeGreaterThanOrEqual(positionValidForMs)
      expect(moved.data).toMatchObject({ roadLeg: snapshot.roadLeg, etaAt: snapshot.stop.etaAt, nearby: snapshot.stop.nearby, arrival: snapshot.arrival })
      expect(Object.keys(moved.data).sort()).toEqual(['arrival', 'courier', 'etaAt', 'nearby', 'roadLeg'])

      // A fix that has gone stale is not shared, in the event either.
      const { trackingPosition } = await import('../../app/Actions/Order/api')
      database.connection().query('UPDATE couriers SET last_ping_at = ? WHERE id = ?').run(new Date(Date.now() - 10 * 60_000).toISOString(), courierId)
      expect((await trackingPosition(orderId))?.courier).toMatchObject({ latitude: null, longitude: null, heading: null, lastPingAt: null, positionValidForMs: 0 })

      publishTrackingChange(otherOrder)
      expect(await frame(unrelated)).toMatchObject({ channel: `private-order.${otherOrder}.tracking`, event: 'order:changed' })

      database.connection().query('UPDATE orders SET tracking_token = ? WHERE id = ?').run(
        crypto.randomUUID().replace(/-/g, '').slice(0, 24), orderId,
      )
      publishTrackingChange(orderId)
      expect((await subscribed.read()).done).toBe(true)
      expect((await get(trackingPath)).status).toBe(404)
    }
    finally {
      await Promise.allSettled([subscribed.cancel(), unrelated.cancel()])
    }
  })

  test('retains and deduplicates recorded fixes without moving a live delivery backwards', async () => {
    const { headers, courierId, pickup, trackingPath } = await deliveryWithCourier()
    const positionPath = `/courier/${courierId}`
    const now = Date.now()
    const [oldRoute] = database.seed('delivery_routes', [{
      courier: 'A Courier', courier_id: courierId, vehicle: 'Bike', stops: 2, delivery_time: 20,
      total_distance: 1400, last_active: now - 180_000, status: 'completed',
      started_at: new Date(now - 240_000).toISOString(), completed_at: new Date(now - 180_000).toISOString(),
    }])

    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    const live = { latitude: 34.04, longitude: -118.43, recordedAt: Date.now() + 200 }
    const livePing = await post(positionPath + '/ping', live, headers)
    expect(livePing.status).toBe(200)
    expect(livePing.body.data).toMatchObject({ ok: true, serverTime: expect.any(Number) })
    const nowhere = await post(positionPath + '/ping', { latitude: 0, longitude: 0 }, headers)
    expect(nowhere.status).toBe(422)
    expect(nowhere.body).toMatchObject({ code: 'out_of_range', serverTime: expect.any(Number) })
    const history = { latitude: 34.05, longitude: -118.42, recordedAt: now - 200_000 }
    const beforeLive = { latitude: 34.06, longitude: -118.42, recordedAt: live.recordedAt - 1 }
    const positions = [live, history, null, beforeLive, { latitude: 34.02, longitude: -118.43 }]

    const duplicate = await Promise.all([
      post(positionPath + '/pings', { positions }, headers),
      post(positionPath + '/pings', { positions }, headers),
    ])
    for (const result of duplicate) {
      expect(result.body.data).toMatchObject({ ok: true, accepted: 3, rejected: 2, refused: { not_a_position: 1, invalid_time: 1 } })
      expect(typeof result.body.data.serverTime).toBe('number')
    }
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ latitude: 34.04, longitude: -118.43 })
    const connection = database.connection()
    expect(connection.query(
      'SELECT COUNT(*) AS count FROM courier_pings WHERE courier_id = ?',
    ).get(courierId)).toEqual({ count: 3 })
    assertDatabaseHas('courier_pings', { courier_id: courierId, delivery_route_id: oldRoute, recorded_at: new Date(history.recordedAt).toISOString() })
    assertDatabaseHas('courier_pings', { courier_id: courierId, recorded_at: new Date(beforeLive.recordedAt).toISOString() })
    const oversized = Array.from({ length: 501 }, (_, index) => ({ ...history, recordedAt: history.recordedAt - index }))
    expect((await post(positionPath + '/pings', { positions: oversized }, headers)).status).toBe(413)
    expect(connection.query(
      'SELECT COUNT(*) AS count FROM courier_pings WHERE courier_id = ?',
    ).get(courierId)).toEqual({ count: 3 })

    const newLive = { latitude: 34.07, longitude: -118.43, recordedAt: live.recordedAt + 100 }
    const previous = { latitude: 34.08, longitude: -118.43, recordedAt: live.recordedAt + 50 }
    expect((await post(positionPath + '/pings', { positions: [newLive, previous] }, headers)).body.data.accepted).toBe(2)
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ latitude: 34.07, longitude: -118.43 })
  })

  test('shares a courier position only when it is fresh and belongs to the active assignment', async () => {
    const { headers, courierId, pickup, routeId, trackingPath } = await deliveryWithCourier()
    const position = { latitude: 34.04, longitude: -118.43, heading: 78 }
    const path = `/courier/${courierId}/ping`
    const recordedAt = Date.now() + 5000
    expect((await post(path, { ...position, recordedAt }, headers)).status).toBe(200)
    const masked = { assignment: routeId, latitude: null, longitude: null, heading: null, lastPingAt: null, positionValidForMs: 0 }
    expect((await get(trackingPath)).body.data.courier).toMatchObject(masked)

    const connection = database.connection()
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await get(trackingPath)).body.data.courier).toMatchObject(masked)

    expect((await post(path, { ...position, recordedAt: recordedAt + 100 }, headers)).status).toBe(200)
    const { courier } = (await get(trackingPath)).body.data
    expect(courier).toMatchObject({ ...position, assignment: routeId, lastPingAt: expect.any(String) })
    expect(courier.positionValidForMs).toBeGreaterThan(0)
    expect(courier.positionValidForMs).toBeLessThanOrEqual(120_000)

    const exhaustedFix = new Date(Date.now() - 121_000).toISOString()
    connection.query('UPDATE delivery_routes SET started_at = ? WHERE id = ?').run(exhaustedFix, routeId)
    connection.query('UPDATE courier_pings SET recorded_at = ? WHERE delivery_route_id = ?').run(exhaustedFix, routeId)
    connection.query('UPDATE couriers SET last_ping_at = ? WHERE id = ?').run(exhaustedFix, courierId)
    expect((await get(trackingPath)).body.data.courier).toMatchObject(masked)
  })

  test('revalidates a buyer tracking link after the private bike router replies', async () => {
    const request = Promise.withResolvers<Request>()
    const finish = Promise.withResolvers<Response>()
    let requests = 0
    const engine = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(incoming) {
      requests++
      request.resolve(incoming)
      return finish.promise
    } })
    const environment = 'TIPAMI_OSRM_NRW_BIKE_URL'
    const before = process.env[environment]
    process.env[environment] = engine.url.origin
    try {
      const { headers, orderId, courierId, pickup, roadPath, stopId, trackingPath } = await roadDelivery('bicycle', 'nordrhein-westfalen')
      expect((await post(`/courier/${courierId}/vehicle`, { vehicleType: 'motor_vehicle' }, headers)).status).toBe(200)
      expect((await get('/orders/track/invalid/route')).status).toBe(404)
      expect((await get(roadPath)).body.data).toBeNull()
      expect(requests).toBe(0)
      expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
      expect((await post(`/courier/${courierId}/ping`, { latitude: 34.017, longitude: -118.490 }, headers)).status).toBe(200)
      expect((await get(trackingPath)).body.data.roadLeg).toBe(stopId)

      const tracked = get(`${roadPath}?lat=0&lon=0`)
      const outbound = await request.promise
      expect(new URL(outbound.url).pathname).toBe('/route/v1/bike/-118.490000,34.017000;-118.488000,34.019000')
      expect(outbound.headers.get('authorization')).toBeNull()
      const duplicate = get(roadPath)
      database.connection().query('UPDATE orders SET tracking_token = ? WHERE id = ?').run('new-token', orderId)
      finish.resolve(Response.json({ code: 'Ok', routes: [{ geometry: {
        type: 'LineString', coordinates: [[-118.49, 34.017], [-118.488, 34.019]],
      } }] }))
      expect((await tracked).status).toBe(404)
      expect((await duplicate).status).toBe(404)
      expect(requests).toBe(1)
      expect((await get('/orders/track/new-token/route')).body.data).toEqual({ leg: stopId, coordinates: [[34.017, -118.49], [34.019, -118.488]] })
      expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)
      expect((await get('/orders/track/new-token/route')).body.data).toBeNull()
      expect(requests).toBe(1)
    }
    finally {
      finish.resolve(new Response(null, { status: 503 }))
      engine.stop(true)
      if (before === undefined)
        delete process.env[environment]
      else
        process.env[environment] = before
    }
  })

  test.skipIf(!process.env.TIPAMI_OSRM_TEST_URL)('returns the actual OSRM road bend through the buyer tracking endpoint', async () => {
    const environment = 'TIPAMI_OSRM_LA_CAR_URL'
    const before = process.env[environment]
    process.env[environment] = process.env.TIPAMI_OSRM_TEST_URL!
    try {
      const { headers, courierId, pickup, roadPath, stopId } = await roadDelivery('motor_vehicle', 'los-angeles')
      expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
      expect((await post(`/courier/${courierId}/ping`, { latitude: 34.017, longitude: -118.490 }, headers)).status).toBe(200)
      const response = await route.handleRequest(new Request(`http://localhost${roadPath}`))
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      const { data } = await response.json() as { data: { leg: number, coordinates: number[][] } }
      expect(data.leg).toBe(stopId)
      expect(data.coordinates[0]).toEqual([34.017, -118.49])
      expect(data.coordinates).toContainEqual([34.017, -118.488])
      expect(data.coordinates.at(-1)).toEqual([34.019, -118.488])
    }
    finally {
      if (before === undefined)
        delete process.env[environment]
      else
        process.env[environment] = before
    }
  })

  test('acceptance and pickup hold courier earnings until one completed drop-off', async () => {
    const { headers, courierId, courierPath, statementPath, pickup, dropoff, trackingPath } = await deliveryWithCourier()
    const { recordPayout } = await import('../../app/Actions/Money/statements')

    expect((await get(courierPath, headers)).body.data.earnings.deliveries).toBe(0)
    expect((await get(statementPath, headers)).body.data).toMatchObject({ outstandingCents: 0, pendingCents: 450 })
    expect(await recordPayout('courier', courierId, 450, { currency: 'eur' })).toEqual({ ok: false, reason: 'limit' })

    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)
    expect((await get(statementPath, headers)).body.data).toMatchObject({ outstandingCents: 0, pendingCents: 450 })
    expect((await post(dropoff + '/start', {}, headers)).status).toBe(200)

    const [first, retry] = await Promise.all([
      post(dropoff + '/complete', { notes: 'Handed over' }, headers),
      post(dropoff + '/complete', { notes: 'Handed over' }, headers),
    ])
    expect(first.status).toBe(200)
    expect(retry.status).toBe(200)
    expect(retry.body.data.completed_at).toBe(first.body.data.completed_at)
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'DELIVERED', courier: null, deliveryIssue: null })
    expect((await get(courierPath, headers)).body.data.earnings).toMatchObject({
      deliveries: 1,
      amounts: expect.arrayContaining([{ currency: 'eur', feeCents: 350, tipCents: 100 }]),
    })
    expect((await get(statementPath, headers)).body.data).toMatchObject({ outstandingCents: 450, pendingCents: 0 })
    expect(await recordPayout('courier', courierId, 450, { currency: 'eur' })).toEqual({ ok: true, paidCents: 450, currency: 'eur' })
    expect((await get(statementPath, headers)).body.data).toMatchObject({ outstandingCents: 0, pendingCents: 0, paidOutCents: 450 })
  })

  test('shows entrance and parking pins only on the assigned courier’s drop-off', async () => {
    const { headers, orderId, courierPath, pickup, trackingPath } = await deliveryWithCourier('bicycle')
    const entrance = { latitude: 34.02012, longitude: -118.49043 }
    const parking = { latitude: 34.0203, longitude: -118.49056 }
    database.connection().query('UPDATE orders SET delivery_pins = ? WHERE id = ?').run(JSON.stringify({
      entrance: [entrance.latitude, entrance.longitude],
      parking: [parking.latitude, parking.longitude],
    }), orderId)

    const beforePickup = await get(courierPath, headers)
    expect((await get(courierPath, { authorization: `Bearer ${await signIn(['courier'])}` })).status).toBe(403)
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)

    const afterPickup = await get(courierPath, headers)
    expect(afterPickup.body.data.current).toMatchObject({ type: 'dropoff', pins: { entrance, parking } })
    expect(beforePickup.body.data.current).toMatchObject({ type: 'pickup', pins: null, pinDirections: { entrance: null, parking: null } })
    for (const [pin, point] of Object.entries({ entrance, parking })) {
      const link = new URL(afterPickup.body.data.current.pinDirections[pin])
      expect(link.searchParams.get('destination')).toBe(`${point.latitude},${point.longitude}`)
      expect(link.searchParams.get('travelmode')).toBe('bicycling')
    }
    expect(JSON.stringify((await get(trackingPath)).body)).not.toContain(String(parking.latitude))
  })

  test('a failed pickup closes its paired drop-off and never makes the earnings payable', async () => {
    const { headers, orderId, courierPath, statementPath, pickup, dropoff, trackingPath } = await deliveryWithCourier()
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ name: 'A Courier' })
    expect((await post(pickup + '/fail', { reason: '   ' }, headers)).status).toBe(422)
    expect((await post(pickup + '/fail', { reason: 'a'.repeat(241) }, headers)).status).toBe(422)
    expect((await post(pickup + '/fail', { reason: 'Closed kitchen' }, headers)).status).toBe(200)
    expect((await post(dropoff + '/start', {}, headers)).status).toBe(403)
    expect((await post(dropoff + '/complete', {}, headers)).status).toBe(403)
    expect((await get(courierPath, headers)).body.data).toMatchObject({ current: null, earnings: { deliveries: 0 } })
    expect((await get(statementPath, headers)).body.data).toMatchObject({
      outstandingCents: 0, pendingCents: 0,
      lines: [{ settlement: 'unearned' }, { settlement: 'unearned' }],
    })
    const tracking = await get(trackingPath)
    expect(tracking.body.data).toMatchObject({ courier: null, deliveryIssue: 'pickup', stop: { type: 'pickup', status: 'failed', etaAt: null } })
    expect(JSON.stringify(tracking.body)).not.toContain('Closed kitchen')
    assertDatabaseHas('delivery_stops', { order_id: orderId, type: 'dropoff', status: 'skipped' })

    const { boardFor } = await import('../../app/Actions/Merchant/board')
    const board = await boardFor('a-shop')
    expect(board?.active).toMatchObject([{ id: orderId, dispatchProgress: 'failed' }])
    expect(JSON.stringify(board)).not.toContain('Closed kitchen')
    expect((await get('/admin/delivery-issues', headers)).status).toBe(403)

    const token = await signIn(['admin'])
    const issues = await get('/admin/delivery-issues', { authorization: `Bearer ${token}` })
    expect((await get('/admin/marketplace-overview', { authorization: `Bearer ${token}` })).body.data.deliveryIssues).toBe(1)
    expect(issues.status).toBe(200)
    expect(issues.body.data).toMatchObject([{
      orderId, businessName: 'A Shop', courierName: 'A Courier', type: 'pickup', reason: 'Closed kitchen',
    }])
  })

  test('a failed drop-off stays unearned and its failure can be retried', async () => {
    const { headers, courierId, courierPath, statementPath, pickup, dropoff, trackingPath } = await deliveryWithCourier()
    const { recordPayout } = await import('../../app/Actions/Money/statements')

    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)
    expect((await post(dropoff + '/start', {}, headers)).status).toBe(200)
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ name: 'A Courier' })
    const failure = await post(dropoff + '/fail', { reason: 'Recipient unavailable' }, headers)
    const retry = await post(dropoff + '/fail', { reason: 'Recipient unavailable' }, headers)

    expect(failure.status).toBe(200)
    const tracking = await get(trackingPath)
    expect(tracking.body.data).toMatchObject({ courier: null, deliveryIssue: 'dropoff', stop: { type: 'dropoff', status: 'failed', etaAt: null } })
    expect(JSON.stringify(tracking.body)).not.toContain('Recipient unavailable')
    expect(retry.status).toBe(200)
    expect(retry.body.data).toMatchObject({ status: 'failed', completed_at: failure.body.data.completed_at })
    expect((await post(dropoff + '/complete', {}, headers)).status).toBe(403)
    expect((await get(courierPath, headers)).body.data).toMatchObject({ current: null, earnings: { deliveries: 0 } })
    expect((await get(statementPath, headers)).body.data).toMatchObject({
      outstandingCents: 0, pendingCents: 0,
      lines: [{ settlement: 'unearned' }, { settlement: 'unearned' }],
    })
    expect(await recordPayout('courier', courierId, 450, { currency: 'eur' })).toEqual({ ok: false, reason: 'limit' })
  })

  test('operations can dispatch another attempt without rewriting the failed stops or paying twice', async () => {
    const { headers, courierId, courierPath, marketId, orderId, pickup, trackingPath } = await deliveryWithCourier()
    const guest = { 'x-visitor': 'replacement123456789012' }
    const [buyer] = database.seed('customers', [{ name: 'Buyer', email: `visitor-${guest['x-visitor']}@demo.tipami.invalid`, avatar: '' }])
    database.connection().run("UPDATE orders SET customer_id = ?, dropoff_pin_code = '0791', dropoff_pin_failures = 5 WHERE id = ?", [buyer!, orderId])
    expect((await post(pickup + '/fail', { reason: 'Kitchen closed' }, headers)).status).toBe(200)
    expect((await post(`/courier/${courierId}/shift`, { online: false }, headers)).status).toBe(200)
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const pickupId = Number(pickup.split('/').at(-1))
    const path = `/admin/delivery-issues/${pickupId}/retry`
    expect((await post(path, { confirmation: 'pickup_ready' }, headers)).status).toBe(403)
    expect((await post(path, { confirmation: 'replacement_ready' }, admin)).status).toBe(422)

    const attempts = await Promise.all([
      post(path, { confirmation: 'pickup_ready' }, admin),
      post(path, { confirmation: 'pickup_ready' }, admin),
    ])
    expect(attempts.map(result => result.status)).toEqual([200, 200])
    expect(attempts[0]!.body.data.retryId).toBe(attempts[1]!.body.data.retryId)
    expect((await get(trackingPath)).body.data).toMatchObject({ courier: null, deliveryIssue: 'retrying' })
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ stopId: pickupId, retrying: true, canRetry: false }])
    expect((await get(courierPath, headers)).body.data.offer).toBeNull()

    const substitute = { authorization: `Bearer ${await signIn(['courier'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users ORDER BY id DESC LIMIT 1').get()!
    const [substituteId] = database.seed('couriers', [factory.courier({ user_id: userId, name: 'Second Courier', status: 'offline' })])
    database.seed('courier_markets', [{ courier_id: substituteId, market_id: marketId }])
    expect((await post(`/courier/${substituteId}/shift`, { online: true }, substitute)).status).toBe(200)
    const substitutePath = `/courier/${substituteId}/console`
    const statement = `/money/courier/${substituteId}?currency=eur`

    async function acceptAndCollect() {
      const { body } = await get(substitutePath, substitute)
      const offer = `/delivery-offers/${body.data.offer.id}/respond`
      const accepting = await Promise.all([post(offer, { accept: true }, substitute), post(offer, { accept: true }, substitute)])
      expect(accepting.map(result => result.status)).toEqual([200, 200])
      const { body: route } = await get(substitutePath, substitute)
      const pickupPath = `/courier/stops/${route.data.current.stopId}`
      const dropoffPath = `/courier/stops/${route.data.remaining[0].stopId}`
      expect(route.data.current.type).toBe('pickup')
      expect((await post(pickupPath + '/start', {}, substitute)).status).toBe(200)
      expect((await post(pickupPath + '/complete', {}, substitute)).status).toBe(200)
      expect((await get(statement, substitute)).body.data).toMatchObject({ pendingCents: 450, outstandingCents: 0 })
      expect((await post(dropoffPath + '/start', {}, substitute)).status).toBe(200)
      return dropoffPath
    }

    const unsuccessful = await acceptAndCollect()
    expect((await post(unsuccessful + '/complete', { pin: '0791' }, substitute)).body.code).toBe('handover_pin_locked')
    expect((await post(unsuccessful + '/fail', { reason: 'Unable to reach customer' }, substitute)).status).toBe(200)
    const failedDropoff = Number(unsuccessful.split('/').at(-1))
    const next = `/admin/delivery-issues/${failedDropoff}/retry`
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ stopId: failedDropoff, canRetry: true }])
    expect((await post(next, { confirmation: 'pickup_ready' }, admin)).status).toBe(422)
    expect((await post(next, { confirmation: 'replacement_ready' }, admin)).status).toBe(200)
    expect((await post(path, { confirmation: 'pickup_ready' }, admin)).body.data.retryId).toBe(attempts[0]!.body.data.retryId)

    const successful = await acceptAndCollect()
    expect((await get(trackingPath)).body.data.dropoffPinCode).toBeUndefined()
    const replacement = (await get(trackingPath, guest)).body.data.dropoffPinCode
    expect(replacement).toMatch(/^\d{4}$/)
    expect(replacement).not.toBe('0791')
    expect((await post(successful + '/complete', { pin: '0791' }, substitute)).body.code).toBe('handover_pin_invalid')
    const replay = await post(next, { confirmation: 'replacement_ready' }, admin)
    expect(replay.status).toBe(200)
    expect(replay.body.data).toEqual({ retryId: expect.any(Number) })
    assertDatabaseHas('orders', { id: orderId, dropoff_pin_code: replacement, dropoff_pin_failures: 1 })
    expect((await post(successful + '/complete', { pin: replacement }, substitute)).status).toBe(200)
    assertDatabaseHas('orders', { id: orderId, dropoff_pin_failures: 0 })
    expect((await get('/admin/delivery-issues', admin)).body.data).toEqual([])
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'DELIVERED', deliveryIssue: null, courier: null })
    expect((await get(statement, substitute)).body.data).toMatchObject({ outstandingCents: 450, pendingCents: 0 })
    expect((await get(substitutePath, substitute)).body.data.earnings.deliveries).toBe(1)
    expect((await get(courierPath, headers)).body.data.earnings.deliveries).toBe(0)
    const connection = database.connection()
    expect(connection.query('SELECT COUNT(DISTINCT delivery_route_id) AS runs FROM delivery_stops WHERE order_id = ?').get(orderId)).toEqual({ runs: 3 })
    expect(connection.query('SELECT COUNT(*) AS credits FROM ledger_entries WHERE order_id = ?').get(orderId)).toEqual({ credits: 2 })
    assertDatabaseHas('delivery_stops', { id: pickupId, status: 'failed', notes: 'Kitchen closed' })
    assertDatabaseHas('delivery_stops', { id: failedDropoff, status: 'failed', notes: 'Unable to reach customer' })
  })

  test('operations can cancel a failed delivery once, withdraw its offer and reverse its allocations', async () => {
    const { headers, businessId, courierPath, orderId, pickup, statementPath, trackingPath } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const stopId = Number(pickup.split('/').at(-1))
    const path = `/admin/delivery-issues/${stopId}`
    expect((await post(path + '/cancel', {}, admin)).status).toBe(409)
    expect((await post(pickup + '/fail', { reason: 'Kitchen closed' }, headers)).status).toBe(200)
    expect((await post(path + '/cancel', {}, headers)).status).toBe(403)
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ stopId, canCancel: true }])
    const replay = await post(path + '/retry', { confirmation: 'pickup_ready' }, admin)
    expect(replay.status).toBe(200)
    const { body: console } = await get(courierPath, headers)
    const offerId = Number(console.data.offer.id)

    database.seed('ledger_entries', [
      { party_type: 'business', party_id: businessId, kind: 'order_revenue', amount_cents: 1380 },
      { party_type: 'business', party_id: businessId, kind: 'tax_withheld', amount_cents: -220 },
      { party_type: 'platform', party_id: 0, kind: 'service_fee', amount_cents: 150 },
      { party_type: 'tax', party_id: 0, kind: 'tax_collected', amount_cents: 220 },
    ].map(entry => ({ ...entry, uuid: crypto.randomUUID(), order_id: orderId, currency: 'eur' })))

    const [first, second] = await Promise.all([post(path + '/cancel', {}, admin), post(path + '/cancel', {}, admin)])
    expect(first.status).toBe(200)
    expect(second).toEqual(first)
    expect(first.body.data).toMatchObject({ paymentState: 'none' })
    expect((await post(path + '/retry-refund', {}, admin)).status).toBe(409)
    assertDatabaseHas('delivery_cancellations', { id: first.body.data.id, order_id: orderId, delivery_stop_id: stopId })
    assertDatabaseHas('delivery_offers', { id: offerId, status: 'withdrawn' })
    assertDatabaseHas('delivery_stops', { id: stopId, status: 'failed', notes: 'Kitchen closed' })
    expect((await post(`/delivery-offers/${offerId}/respond`, { accept: true }, headers)).status).toBe(409)
    expect((await get('/admin/delivery-issues', admin)).body.data).toEqual([])
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'CANCELLED', courier: null, cancellationPayment: 'none' })
    expect((await get(statementPath, headers)).body.data).toMatchObject({
      outstandingCents: 0,
      pendingCents: 0,
      lines: [{ settlement: 'unearned' }, { settlement: 'unearned' }],
    })
    const { statementFor } = await import('../../app/Actions/Money/statements')
    expect(await statementFor('business', businessId, 'eur')).toMatchObject({ outstandingCents: 0, pendingCents: 0 })
    expect(database.connection().query(
      "SELECT amount_cents FROM ledger_entries WHERE order_id = ? AND kind = 'refund' ORDER BY amount_cents",
    ).all(orderId)).toEqual([-1380, -220, -150, 220].map(amount_cents => ({ amount_cents })))
  })

  test('operations can reopen only an exhausted offer round and preserve its history', async () => {
    const { headers, courierPath, marketId, pickup, trackingPath } = await deliveryWithCourier()
    const second = { authorization: `Bearer ${await signIn(['courier'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users ORDER BY id DESC LIMIT 1').get()!
    const [secondId] = database.seed('couriers', [factory.courier({ user_id: userId, name: 'Second Courier', status: 'offline' })])
    database.seed('courier_markets', [{ courier_id: secondId, market_id: marketId }])

    expect((await post(pickup + '/fail', { reason: 'Kitchen closed' }, headers)).status).toBe(200)
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const stopId = Number(pickup.split('/').at(-1))
    const path = `/admin/delivery-issues/${stopId}/retry`
    const confirmation = 'pickup_ready'
    const original = await post(path, { confirmation }, admin)
    expect(original.status).toBe(200)
    const { retryId: priorRetryId } = original.body.data
    const reopen = { confirmation, priorRetryId }
    const { body: first } = await get(courierPath, headers)
    expect((await post(path, reopen, admin)).status).toBe(409)
    expect((await post(path, { ...reopen, priorRetryId: String(priorRetryId) }, admin)).status).toBe(422)
    expect((await post(path, { ...reopen, priorRetryId: priorRetryId + 100 }, admin)).status).toBe(409)
    expect((await post(`/delivery-offers/${first.data.offer.id}/respond`, { accept: false }, headers)).status).toBe(200)

    // An untried courier who is off shift still has their chance in this round.
    expect((await post(path, reopen, admin)).status).toBe(409)
    expect((await get(trackingPath)).body.data.deliveryIssue).toBe('retrying')
    expect((await post(`/courier/${secondId}/shift`, { online: true }, second)).status).toBe(200)
    const { body: secondConsole } = await get(`/courier/${secondId}/console`, second)
    const expiredOfferId = secondConsole.data.offer.id
    database.connection().query('UPDATE delivery_offers SET expires_at = 0 WHERE id = ?').run(expiredOfferId)
    expect((await post(path, reopen, admin)).status).toBe(409)

    const { expireDeliveryOffer } = await import('../../app/Actions/Delivery/dispatch')
    await expireDeliveryOffer(expiredOfferId)
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ retryId: priorRetryId, canReopen: true }])
    expect((await get(trackingPath)).body.data).toMatchObject({ deliveryIssue: 'exhausted', courier: null })
    const { boardFor } = await import('../../app/Actions/Merchant/board')
    expect((await boardFor('a-shop'))?.active).toMatchObject([{ dispatchProgress: 'exhausted' }])
    expect((await post(path, reopen, headers)).status).toBe(403)

    const rounds = await Promise.all([post(path, reopen, admin), post(path, reopen, admin)])
    expect(rounds.map(result => result.status)).toEqual([200, 200])
    const { retryId } = rounds[0]!.body.data
    expect(retryId).not.toBe(priorRetryId)
    expect(rounds[1]!.body.data.retryId).toBe(retryId)
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ retryId, canReopen: false }])
    expect((await get(trackingPath)).body.data.deliveryIssue).toBe('retrying')

    const offer = database.connection().query<{ id: number, courier_id: number }, [number]>(
      "SELECT id, courier_id FROM delivery_offers WHERE delivery_retry_id = ? AND status = 'pending'",
    ).all(retryId)
    expect(offer).toHaveLength(1)
    expect((await post(`/delivery-offers/${offer[0]!.id}/respond`, { accept: true }, offer[0]!.courier_id === secondId ? second : headers)).status).toBe(200)
    expect((await post(path, reopen, admin)).body.data.retryId).toBe(retryId)
    expect((await get('/admin/delivery-issues', admin)).body.data).toEqual([])
    assertDatabaseHas('delivery_retries', { id: priorRetryId, delivery_stop_id: stopId, round: 1, delivery_route_id: null })
    assertDatabaseHas('delivery_retries', { id: retryId, delivery_stop_id: stopId, round: 2 })
    assertDatabaseHas('delivery_offers', { id: first.data.offer.id, delivery_retry_id: priorRetryId, status: 'declined' })
    assertDatabaseHas('delivery_offers', { id: expiredOfferId, delivery_retry_id: priorRetryId, status: 'expired' })
  })

  test('operations can grant and remove market coverage for a linked courier', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [userId] = database.seed('users', [{ name: 'Courier', email: 'coverage@example.invalid', password: 'x' }])
    const [courierId] = database.seed('couriers', [factory.courier({ user_id: userId })])
    const token = await signIn(['admin'])
    const headers = { authorization: `Bearer ${token}` }
    const path = `/admin/courier-coverage/${courierId}/${marketId}`

    expect((await post(path, { enabled: 'true' }, headers)).status).toBe(422)
    expect((await post(path, { enabled: true }, headers)).status).toBe(200)
    expect((await get('/admin/courier-coverage', headers)).body.data.couriers[0].marketIds).toEqual([marketId])
    expect((await post(path, { enabled: false }, headers)).status).toBe(200)
    expect((await get('/admin/courier-coverage', headers)).body.data.couriers[0].marketIds).toEqual([])
  })

  test('an accepted delivery can finish while the market pauses new orders', async () => {
    const { headers, marketId, pickup, dropoff, trackingPath } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    expect((await post(`/admin/markets/${marketId}/orders`, { paused: true }, admin)).status).toBe(200)
    for (const path of [pickup, dropoff]) {
      expect((await post(`${path}/start`, {}, headers)).status).toBe(200)
      expect((await post(`${path}/complete`, {}, headers)).status).toBe(200)
    }
    expect((await get(trackingPath)).body.data.status).toBe('DELIVERED')
  })

  test('coverage separates available couriers, pending offers, and unstarted deliveries', async () => {
    const { businessId, marketId, courierId, headers, pickup } = await deliveryWithCourier()
    const [availableUser, offeredUser] = database.seed('users', [
      { name: 'Available Courier', email: 'available@example.invalid', password: 'x' },
      { name: 'Offered Courier', email: 'offered@example.invalid', password: 'x' },
    ])
    const [availableId, offeredId] = database.seed('couriers', [
      factory.courier({ user_id: availableUser, name: 'Available Courier' }),
      factory.courier({ user_id: offeredUser, name: 'Offered Courier' }),
    ])
    database.seed('courier_markets', [availableId, offeredId].map(id => ({ courier_id: id, market_id: marketId })))
    const [readyId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, order_type: 'DELIVERY', status: 'SHIPPED', total_amount: 1800,
    }])
    database.seed('delivery_offers', [{
      uuid: crypto.randomUUID(), courier_id: offeredId, order_id: readyId, status: 'pending',
      expires_at: Math.floor(Date.now() / 1000) + 60,
    }])
    database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, order_type: 'DELIVERY', status: 'SHIPPED', total_amount: 1800,
    }])
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const coverage = '/admin/courier-coverage'
    const { data } = (await get(coverage, admin)).body
    expect(data.markets).toMatchObject([{ id: marketId, available: 1, offered: 1, assigned: 1, onShift: 3, waiting: 1 }])
    expect(data.couriers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: availableId, capacity: 'available', assignedAt: null }),
      expect.objectContaining({ id: offeredId, capacity: 'offered', assignedAt: null }),
      expect.objectContaining({ id: courierId, capacity: 'on_delivery', assignedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.+Z$/) }),
    ]))

    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await get(coverage, admin)).body.data.couriers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: courierId, capacity: 'on_delivery', assignedAt: null }),
    ]))
  })

  test('a private courier invitation grants the signing-in recipient one off-shift profile in the invited market', async () => {
    const previousSecret = process.env.STACKS_SIGNED_URL_SECRET
    process.env.STACKS_SIGNED_URL_SECRET = 'tipami-test-invitations-signing-key'
    try {
      const { marketId } = seedShop()
      database.seed('roles', [{ name: 'courier', guard_name: 'web', description: 'Courier' }])
      const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
      const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
      const recipient = { authorization: `Bearer ${await signIn(['customer'], 'new-courier@example.invalid')}` }
      const invitations = '/admin/courier-invitations'
      const preview = '/courier-invitation/preview'
      const accept = '/courier-invitation/accept'

      expect((await get(invitations)).status).toBe(401)
      expect((await get(invitations, demo)).status).toBe(403)
      expect((await post(invitations, { email: 'new-courier@example.invalid', marketId }, demo)).status).toBe(403)
      expect((await post(invitations, { email: 'ops@tipami.test', marketId }, admin)).status).toBe(422)
      const invite = await post(invitations, { email: ' New-Courier@Example.Invalid ', marketId }, admin)
      expect(invite.status).toBe(201)
      expect((await post(invitations, { email: 'new-courier@example.invalid', marketId }, admin)).status).toBe(409)
      const link = new URL(invite.body.data.link)
      expect(link.pathname).toBe('/account')
      expect(link.search).toBe('')
      expect(link.hash).not.toContain('@')
      const payload = { challenge: link.hash.slice(1) }
      const list = await get(invitations, admin)
      expect(list.body.data).toMatchObject([{ status: 'pending', email: 'new-courier@example.invalid', marketName: 'Los Angeles' }])
      expect(list.body.data[0].link).toBeUndefined()
      const linkPath = `${invitations}/${list.body.data[0].id}/link`
      expect((await get(linkPath, demo)).status).toBe(403)
      expect((await get(linkPath, admin)).body.data.link).toBe(link.href)
      expect((await post(preview, payload)).status).toBe(401)
      expect((await post(preview, payload, demo)).status).toBe(403)
      expect((await post(accept, payload, demo)).status).toBe(403)
      expect((await post(accept, { challenge: payload.challenge.replace('signature=', 'signature=0') }, recipient)).status).toBe(404)
      expect((await post(preview, payload, recipient)).body.data).toEqual({ market: 'Los Angeles', accepted: false, vehicleType: null })
      expect(await post(accept, payload, recipient)).toMatchObject({ status: 422, body: { code: 'vehicle_required' } })
      expect((await post(accept, { ...payload, vehicleType: 'Bike 0071' }, recipient)).status).toBe(422)
      assertDatabaseCount('couriers', 0)
      assertDatabaseCount('courier_markets', 0)
      assertDatabaseHas('courier_invitations', { id: list.body.data[0].id, status: 'pending', accepted_by_user_id: null })

      expect((await post(accept, { ...payload, vehicleType: 'bicycle' }, recipient)).status).toBe(200)
      expect((await post(accept, { ...payload, vehicleType: 'motor_vehicle' }, recipient)).status).toBe(200)
      expect((await post(preview, payload, recipient)).body.data.accepted).toBe(true)
      assertDatabaseCount('couriers', 1)
      assertDatabaseCount('courier_markets', 1)
      const profile = database.connection().query<{ id: number, user_id: number }, []>('SELECT id,user_id FROM couriers').get()!
      assertDatabaseHas('couriers', { id: profile.id, status: 'offline', vehicle_type: 'bicycle' })
      assertDatabaseHas('courier_markets', { courier_id: profile.id, market_id: marketId })
      assertDatabaseHas('courier_invitations', { id: list.body.data[0].id, status: 'accepted', accepted_by_user_id: profile.user_id })
      const vehiclePath = `/courier/${profile.id}/vehicle`
      const consolePath = `/courier/${profile.id}/console`
      expect((await get(consolePath, recipient)).body.data.courier.vehicleType).toBe('bicycle')
      expect((await post(vehiclePath, { vehicleType: 'motor_vehicle' })).status).toBe(401)
      expect((await post(vehiclePath, { vehicleType: 'motor_vehicle' }, admin)).status).toBe(403)
      expect((await post(vehiclePath, { vehicleType: 'motor_vehicle' }, demo)).status).toBe(403)
      expect((await post(vehiclePath, { vehicleType: null }, recipient)).status).toBe(422)
      expect((await get(consolePath, recipient)).body.data.courier.vehicleType).toBe('bicycle')
      expect(await post(vehiclePath, { vehicleType: 'motor_vehicle' }, recipient))
        .toMatchObject({ status: 200, body: { data: { vehicleType: 'motor_vehicle' } } })
      expect((await get(consolePath, recipient)).body.data.courier.vehicleType).toBe('motor_vehicle')
      expect((await post(`${invitations}/${list.body.data[0].id}/revoke`, {}, admin)).status).toBe(409)

      const next = await post(invitations, { email: 'new-courier@example.invalid', marketId }, admin)
      const pending = (await get(invitations, admin)).body.data[0]
      expect((await post(`${invitations}/${pending.id}/revoke`, {}, admin)).status).toBe(200)
      expect((await post(accept, { challenge: new URL(next.body.data.link).hash.slice(1) }, recipient)).status).toBe(404)
      assertDatabaseHas('courier_invitations', { id: pending.id, status: 'revoked' })

      const expiring = (await post(invitations, { email: 'new-courier@example.invalid', marketId }, admin)).body.data
      database.connection().query('UPDATE courier_invitations SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), expiring.id)
      const expired = await post(preview, { challenge: new URL(expiring.link).hash.slice(1) }, recipient)
      expect(expired).toMatchObject({ status: 410, body: { code: 'expired' } })
      expect((await get(`${invitations}/${expiring.id}/link`, admin)).status).toBe(409)
      expect((await get(invitations, admin)).body.data[0].status).toBe('expired')
    }
    finally {
      if (previousSecret === undefined)
        delete process.env.STACKS_SIGNED_URL_SECRET
      else
        process.env.STACKS_SIGNED_URL_SECRET = previousSecret
    }
  })
})
