import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { route } from '@stacksjs/router'
import { Storage } from '@stacksjs/storage'
import { getMarketplaceConfig, invalidateMarketplaceConfigCache, saveMarketplaceConfigOverride } from '../../app/Actions/Config/marketplace'
import { configureLoyaltyProgram } from '../../app/Actions/Loyalty/rewards'
import { customerForAccount, customerForVisitor } from '../../app/Actions/Visitor/identity'
import { assertDatabaseHas } from '../support/database'
import { routeHarness } from '../support/route-harness'

/**
 * A buyer's own account routes: redeeming a punch card, the Co-op Pass, a
 * referral, a table reservation, a profile, a push device, and the public
 * reads a client starts from (the CSRF cookie, the marketplace config and
 * stored photos). Each is answered for its owner and refused to everyone else.
 */

const { database, get, post, CSRF, read, seedShop, signIn } = routeHarness()

const visitor = 'accountroutesvisitor01'
const stranger = 'accountroutesstranger1'

async function remove(path: string, headers: Record<string, string> = {}) {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, {
    method: 'DELETE',
    headers: { 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}`, ...headers },
  })))
}

async function signedIn(email: string) {
  const token = await signIn([], email)
  const user = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!
  return { headers: { authorization: `Bearer ${token}` }, userId: user.id }
}

async function withConfig(patch: Parameters<typeof saveMarketplaceConfigOverride>[0], verify: () => Promise<void>) {
  try {
    await saveMarketplaceConfigOverride(patch)
    await verify()
  }
  finally {
    database.connection().query("DELETE FROM marketplace_settings WHERE key = 'marketplace_config'").run()
    invalidateMarketplaceConfigCache()
  }
}

describe('a punch card is redeemed only by the buyer who filled it', () => {
  async function stampShop(stamps: number, minOrderCents = 0) {
    const { businessId } = seedShop({ slug: 'stamp-cafe', name: 'Stamp Cafe' })
    expect(await configureLoyaltyProgram('stamp-cafe', { targetStamps: 3, rewardCents: 500, minOrderCents })).toMatchObject({ ok: true })
    const customerId = (await customerForVisitor(visitor, 'Regular'))!
    database.seed('loyalty_cards', [{ uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, stamps }])
    return { businessId, customerId }
  }

  test('a full card turns into credit once', async () => {
    const { businessId } = await stampShop(3)

    const redeemed = await post('/loyalty/stamp-cafe/redeem', {}, { 'x-visitor': visitor })
    expect(redeemed).toMatchObject({ status: 200, body: { data: { ok: true, creditCents: 500, remainingStamps: 0 } } })
    assertDatabaseHas('loyalty_cards', { business_id: businessId, stamps: 0 })

    const again = await post('/loyalty/stamp-cafe/redeem', {}, { 'x-visitor': visitor })
    expect(again.status).toBe(409)
    expect(again.body.message).toBeString()
  })

  test('a reward with a minimum order waits for checkout and keeps its stamps', async () => {
    const { businessId } = await stampShop(3, 1000)
    const refused = await post('/loyalty/stamp-cafe/redeem', {}, { 'x-visitor': visitor })
    expect(refused.status).toBe(409)
    expect(refused.body.message).toContain('$10.00')
    assertDatabaseHas('loyalty_cards', { business_id: businessId, stamps: 3 })
  })

  test('nobody else can spend it, and a card short of its stamps stays as it is', async () => {
    const { businessId } = await stampShop(3)

    expect((await post('/loyalty/stamp-cafe/redeem', {})).status).toBe(403)
    // A browser Tipami has never seen has no card anywhere; one it knows has none here.
    expect((await post('/loyalty/stamp-cafe/redeem', {}, { 'x-visitor': stranger })).status).toBe(403)
    await customerForVisitor(stranger, 'Stranger')
    expect((await post('/loyalty/stamp-cafe/redeem', {}, { 'x-visitor': stranger })).status).toBe(409)
    expect((await post('/loyalty/nowhere/redeem', {}, { 'x-visitor': visitor })).status).toBe(404)
    assertDatabaseHas('loyalty_cards', { business_id: businessId, stamps: 3 })

    database.connection().query('UPDATE loyalty_cards SET stamps = 2 WHERE business_id = ?').run(businessId)
    expect((await post('/loyalty/stamp-cafe/redeem', {}, { 'x-visitor': visitor })).status).toBe(409)
    assertDatabaseHas('loyalty_cards', { business_id: businessId, stamps: 2 })
  })
})

describe('the Co-op Pass is the signed-in account\'s own', () => {
  test('starting or ending one needs an account', async () => {
    expect(await post('/membership/activate', { currency: 'usd' }, { 'x-visitor': visitor }))
      .toMatchObject({ status: 401, body: { code: 'sign_in_required', message: 'Sign in first.' } })
    expect((await post('/membership/cancel', {}, { 'x-visitor': visitor })).status).toBe(401)
    expect((await post('/membership/cancel', {}, { authorization: 'Bearer not-a-real-token' })).status).toBe(401)
  })

  test('reading one needs an account, and shows only the caller\'s own', async () => {
    expect((await get('/membership', { 'x-visitor': visitor })).status).toBe(401)
    const mine = await signedIn('pass-reader@example.invalid')
    const theirs = await signedIn('pass-holder@example.invalid')
    database.seed('membership_passes', [{ uuid: crypto.randomUUID(), user_id: theirs.userId, status: 'active', currency: 'eur', monthly_cents: 699, stripe_subscription_id: 'sub_theirs', current_period_end: '2099-01-01T00:00:00.000Z' }])

    expect(await get('/membership?currency=eur', theirs.headers)).toMatchObject({ status: 200, body: { data: { pass: { status: 'active', monthlyCents: 699, ends: false } } } })
    expect(await get('/membership?currency=eur', mine.headers)).toMatchObject({ status: 200, body: { data: { pass: null } } })
    const { features } = await getMarketplaceConfig()
    await withConfig({ features: { ...features, membershipPass: false } }, async () => {
      // Off sale, and still there for whoever has to cancel it.
      expect(await get('/membership', theirs.headers)).toMatchObject({ body: { data: { offer: null, pass: { status: 'active' } } } })
    })
  })

  test('a marketplace without the pass refuses to start one', async () => {
    const { headers } = await signedIn('pass-off@example.invalid')
    const { features } = await getMarketplaceConfig()

    await withConfig({ features: { ...features, membershipPass: false } }, async () => {
      const refused = await post('/membership/activate', { currency: 'usd' }, headers)
      expect(refused.status).toBe(403)
      expect(refused.body.message).toBeString()
    })
  })

  test('cancelling ends only the caller\'s own unpaid pass', async () => {
    const mine = await signedIn('pass-mine@example.invalid')
    const theirs = await signedIn('pass-theirs@example.invalid')
    database.seed('membership_passes', [
      { uuid: crypto.randomUUID(), user_id: mine.userId, status: 'pending', currency: 'usd', monthly_cents: 999 },
      { uuid: crypto.randomUUID(), user_id: theirs.userId, status: 'pending', currency: 'usd', monthly_cents: 999 },
    ])

    expect(await post('/membership/cancel', {}, mine.headers)).toMatchObject({ status: 200, body: { data: { ok: true, endsAt: null } } })
    assertDatabaseHas('membership_passes', { user_id: mine.userId, status: 'cancelled' })
    assertDatabaseHas('membership_passes', { user_id: theirs.userId, status: 'pending' })
  })
})

describe('a referral is redeemed against the redeemer\'s own order', () => {
  test('a code and an order are required, and only from a verified account', async () => {
    expect((await post('/referrals/redeem', { code: '', orderId: 1 })).status).toBe(422)
    expect((await post('/referrals/redeem', { code: 'TIPAMI-ABC', orderId: 0 })).status).toBe(422)
    const refused = await post('/referrals/redeem', { code: 'TIPAMI-ABC', orderId: 1 }, { 'x-visitor': visitor })
    expect(refused.status).toBe(403)
    expect(refused.body.message).toBeString()
  })

  test('somebody else\'s order is not found, rather than credited', async () => {
    const { businessId } = seedShop()
    const owner = (await customerForVisitor(stranger, 'Someone else'))!
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: owner, status: 'DELIVERED', order_type: 'PICKUP',
      subtotal_cents: 3000, tax_amount: 0, delivery_fee: 0, service_fee_cents: 0, tip_amount: 0, total_amount: 3000,
      discount_amount: 0, currency: 'usd', delivery_address: '', special_instructions: '',
      tracking_token: crypto.randomUUID().replaceAll('-', '').slice(0, 24),
    }])
    const redeemer = await signedIn('referral-redeemer@example.invalid')
    database.connection().query('UPDATE users SET email_verified_at = ? WHERE id = ?').run('2026-12-01 10:00:00', redeemer.userId)
    await customerForAccount(redeemer.userId)

    const refused = await post('/referrals/redeem', { code: 'TIPAMI-ABC', orderId }, { ...redeemer.headers, 'x-visitor': visitor })
    expect(refused.status).toBe(404)
    expect(await database.connection().query('SELECT COUNT(*) AS count FROM store_credits').get()).toEqual({ count: 0 })
  })
})

describe('a table reservation is cancelled only by whoever booked it', () => {
  async function booking(status = 'confirmed') {
    const { businessId } = seedShop({ offers_dine_in: 1 })
    const customerId = (await customerForVisitor(visitor, 'Diner'))!
    const [id] = database.seed('table_reservations', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, guest_name: 'Diner', party_size: 2,
      reserved_date: '2026-12-24', time_slot: '19:00', status, confirmation_code: 'RSV-TEST1',
    }])
    return id!
  }

  test('the booker cancels it, once', async () => {
    const id = await booking()

    expect(await remove(`/reservations/${id}`, { 'x-visitor': visitor })).toMatchObject({ status: 200, body: { data: { ok: true, id } } })
    assertDatabaseHas('table_reservations', { id, status: 'cancelled' })
    expect((await remove(`/reservations/${id}`, { 'x-visitor': visitor })).status).toBe(409)
  })

  test('a stranger, another browser and a missing booking are all refused', async () => {
    const id = await booking()
    await customerForVisitor(stranger, 'Stranger')

    expect((await remove(`/reservations/${id}`)).status).toBe(403)
    expect((await remove(`/reservations/${id}`, { 'x-visitor': stranger })).status).toBe(403)
    expect((await remove(`/reservations/${id + 1}`, { 'x-visitor': visitor })).status).toBe(404)
    expect((await route.handleRequest(new Request(`http://localhost/reservations/${id}`, {
      method: 'DELETE',
      headers: { 'x-visitor': visitor },
    })))?.status).toBe(403)
    assertDatabaseHas('table_reservations', { id, status: 'confirmed' })
  })
})

describe('a profile is read and written by its own account', () => {
  test('signed out, or with a made-up token, there is no profile', async () => {
    expect(await get('/profile')).toMatchObject({ status: 401, body: { code: 'sign_in_required', message: 'Sign in first.' } })
    expect((await get('/profile', { authorization: 'Bearer not-a-real-token' })).status).toBe(401)
    expect((await post('/profile', { bio: 'Hello' })).status).toBe(401)
  })

  test('the refusal is in the language the request asks for, by cookie, header or prefix', async () => {
    expect(await get('/profile', { 'accept-language': 'de-DE,de;q=0.9,en;q=0.5' })).toMatchObject({ status: 401, body: { code: 'sign_in_required', message: 'Melde dich zuerst an.' } })
    expect(await get('/profile', { 'accept-language': 'de', 'cookie': 'locale=nl' })).toMatchObject({ body: { message: 'Log eerst in.' } })
    expect(await get('/profile?locale=nl')).toMatchObject({ body: { message: 'Log eerst in.' } })
    expect(await get('/profile', { 'accept-language': 'fr' })).toMatchObject({ body: { message: 'Sign in first.' } })
  })

  test('the account gets its own profile, made on first read', async () => {
    const { headers, userId } = await signedIn('profile-owner@example.invalid')

    const first = await get('/profile', headers)
    expect(first.status).toBe(200)
    expect(first.body.data.handle).toBeString()
    assertDatabaseHas('profiles', { user_id: userId, handle: first.body.data.handle })

    expect((await get('/profile', headers)).body.data.handle).toBe(first.body.data.handle)
  })
})

describe('a push device is unregistered only by the account or browser that owns it', () => {
  test('a short token is refused, and nobody can switch off another person\'s phone', async () => {
    const owner = await signedIn('push-owner@example.invalid')
    const other = await signedIn('push-other@example.invalid')
    const token = 'device-token-0123456789abcdef'
    database.seed('push_devices', [{ uuid: crypto.randomUUID(), user_id: owner.userId, platform: 'ios', token, active: 1 }])

    expect((await post('/push/unregister', { platform: 'ios', token: 'short' }, owner.headers)).status).toBe(422)
    expect(await post('/push/unregister', { platform: 'ios', token }, other.headers)).toMatchObject({ status: 200, body: { data: { ok: true } } })
    expect(await post('/push/unregister', { platform: 'ios', token }, { 'x-visitor': stranger })).toMatchObject({ status: 200 })
    assertDatabaseHas('push_devices', { token, active: 1 })

    await post('/push/unregister', { platform: 'ios', token }, owner.headers)
    assertDatabaseHas('push_devices', { token, active: 0 })
  })

  test('a guest browser unregisters the device it registered', async () => {
    const customerId = (await customerForVisitor(visitor, 'Guest'))!
    const token = 'guest-device-token-0123456789'
    database.seed('push_devices', [{ uuid: crypto.randomUUID(), customer_id: customerId, platform: 'android', token, active: 1 }])

    expect((await post('/push/unregister', { platform: 'android', token })).status).toBe(422)
    expect((await post('/push/unregister', { platform: 'android', token }, { 'x-visitor': visitor })).status).toBe(200)
    assertDatabaseHas('push_devices', { token, active: 0 })
  })
})

describe('the public reads a client starts from', () => {
  test('a CSRF cookie that is not one of ours is replaced, not echoed back', async () => {
    const response = await route.handleRequest(new Request('http://localhost/csrf', {
      headers: { cookie: 'X-CSRF-Token=<script>' },
    }))
    const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? ''

    expect(response.status).toBe(204)
    expect(cookie).toMatch(/^X-CSRF-Token=[a-f0-9]{64}$/)
  })

  test('the marketplace config is public and follows an operator override', async () => {
    const { features } = await getMarketplaceConfig()
    const config = await get('/config/marketplace')
    expect(config.status).toBe(200)
    expect(config.body.data.features).toEqual(features)

    await withConfig({ features: { ...features, loyalty: !features.loyalty } }, async () => {
      expect((await get('/config/marketplace')).body.data.features.loyalty).toBe(!features.loyalty)
    })
  })
})

describe('stored photos', () => {
  const root = mkdtempSync(join(tmpdir(), 'tipami-route-media-'))

  beforeAll(() => {
    Storage.configure('route-media', { driver: 'local', root } as never)
    Storage.setDefaultDisk('route-media')
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('a listed place\'s photo is served immutable, and anything else is a 404', async () => {
    const { businessId } = seedShop()
    const uuid = crypto.randomUUID()
    const bytes = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3])
    await Storage.put(`media/businesses/${uuid}.jpg`, bytes)
    database.seed('business_photos', [{ uuid, business_id: businessId, url: `/api/media/businesses/${uuid}`, position: 0 }])

    const photo = await route.handleRequest(new Request(`http://localhost/media/businesses/${uuid}`))
    expect(photo.status).toBe(200)
    expect(photo.headers.get('content-type')).toBe('image/jpeg')
    expect(photo.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(photo.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(bytes)

    expect((await get(`/media/avatars/${uuid}`)).status).toBe(404)
    expect((await get('/media/businesses/not-a-uuid')).status).toBe(404)
    expect((await get(`/media/businesses/${crypto.randomUUID()}`)).status).toBe(404)

    database.connection().query('UPDATE businesses SET deleted_at = ? WHERE id = ?').run('2026-12-01 10:00:00', businessId)
    expect((await get(`/media/businesses/${uuid}`)).status).toBe(404)
  })

  test('a review photo shows only once its review is published', async () => {
    const { businessId } = seedShop()
    const reviewId = database.seed('business_reviews', [{ business_id: businessId, rating: 5, body: 'Lovely', is_published: 0 }])[0]!
    const uuid = crypto.randomUUID()
    await Storage.put(`media/reviews/${uuid}.jpg`, new Uint8Array([0xFF, 0xD8, 9]))
    database.seed('review_photos', [{ uuid, business_review_id: reviewId, url: `/api/media/reviews/${uuid}` }])

    expect((await get(`/media/reviews/${uuid}`)).status).toBe(404)
    database.connection().query('UPDATE business_reviews SET is_published = 1 WHERE id = ?').run(reviewId)
    expect((await route.handleRequest(new Request(`http://localhost/media/reviews/${uuid}`))).status).toBe(200)
  })
})
