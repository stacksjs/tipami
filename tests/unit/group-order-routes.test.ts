import { beforeAll, describe, expect, test } from 'bun:test'
import { route } from '@stacksjs/router'
import { readNativeGroupPayment, readNativePayment } from '../../app/Actions/Payment/native-handoff'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'
import { loadApiRoutes } from '../support/api-routes'

/**
 * Group orders over HTTP.
 *
 * The rules are tested where they live, in group-order.test.ts. This is the
 * part only real requests can show: that the routes exist, that who is asking
 * is taken from the `x-visitor` header and never from the body, and that
 * checking a group out is the ordinary `POST /orders` with the group named.
 */

const database = refreshDatabase({ auth: true })

beforeAll(async () => {
  await loadApiRoutes()
})

const CSRF = 'group-order-routes-csrf'
const HOST = { 'x-visitor': 'grouproutehost0000000001' }
const ANA = { 'x-visitor': 'grouprouteana00000000001' }

async function read(response: Response): Promise<{ status: number, body: any }> {
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function get(path: string, headers: Record<string, string> = {}) {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, { headers })))
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}`, ...headers },
    body: JSON.stringify(body ?? {}),
  })))
}

function shop() {
  const [marketId] = database.seed('markets', [factory.market({ slug: 'los-angeles', currency: 'usd', default_tax_rate: 0, is_active: 1 })])
  const [businessId] = database.seed('businesses', [factory.business({ slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, market_id: marketId })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const [dish, side] = database.seed('products', [
    factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'A Side', price: 400, business_id: businessId, category_id: categoryId }),
  ])
  return { dish: dish!, side: side! }
}

describe('a group order, request by request', () => {
  test('is started, filled by two browsers, read, locked and checked out by its host', async () => {
    const { dish, side } = shop()

    const started = await post('/groups', { businessSlug: 'a-shop', name: 'Chris' }, HOST)
    expect(started.status).toBe(201)
    const code = started.body.data.code as string
    expect(started.body.data).toMatchObject({ isHost: true, status: 'open' })

    expect((await post(`/groups/${code}/lines`, { name: 'Chris', lines: [{ productId: dish, quantity: 1 }] }, HOST)).status).toBe(200)
    const ana = await post(`/groups/${code}/lines`, { name: 'Ana', lines: [{ productId: side, quantity: 2 }] }, ANA)
    expect(ana.body.data).toMatchObject({ isHost: false, myName: 'Ana', lineCount: 2, subtotalCents: 1800 })

    // The slug is part of the question, and a private answer is not cached.
    expect((await get(`/groups/${code}?business=another-place`, ANA)).status).toBe(404)
    const seen = await route.handleRequest(new Request(`http://localhost/groups/${code}?business=a-shop`, { headers: ANA }))
    expect(seen.status).toBe(200)
    expect(seen.headers.get('cache-control')).toContain('no-store')

    // Who is asking comes from the header. A body claiming to be the host is just a body.
    expect((await post(`/groups/${code}/status`, { status: 'locked', visitorToken: HOST['x-visitor'] }, ANA)).status).toBe(403)
    expect((await post(`/groups/${code}/status`, { status: 'sideways' }, HOST)).status).toBe(422)
    expect((await post(`/groups/${code}/status`, { status: 'locked' }, HOST)).body.data.status).toBe('locked')
    expect((await post(`/groups/${code}/name`, { name: 'Ana M.' }, ANA)).status).toBe(409)

    const guestCheckout = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [], groupCode: code }, ANA)
    expect(guestCheckout).toMatchObject({ status: 422, body: { code: 'group_unavailable' } })

    const quote = await post('/orders/quote', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [], groupCode: code }, HOST)
    expect(quote.body.data.subtotalCents).toBe(1800)

    const placed = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId: side, quantity: 40 }], groupCode: code }, HOST)
    expect(placed.status).toBe(201)
    expect(placed.body.data.pricing.subtotalCents).toBe(1800)
    assertDatabaseCount('orders', 1)
    assertDatabaseHas('group_orders', { code, status: 'ordered' })

    expect((await get(`/groups/${code}?business=a-shop`, HOST)).body.data).toMatchObject({ status: 'ordered', trackingToken: placed.body.data.trackingToken })
    expect((await get(`/groups/${code}?business=a-shop`, ANA)).body.data.trackingToken).toBe(null)
  })

  test('a returning diner gets their agreed dishes and the host alone gets checkout choices', async () => {
    const { dish, side } = shop()
    const code = (await post('/groups', { businessSlug: 'a-shop', name: 'Chris' }, HOST)).body.data.code
    const group = '/groups/' + code
    for (const [viewer, productId] of [[HOST, dish], [ANA, side]] as const)
      expect((await post(group + '/lines', { name: 'Same name', lines: [{ productId, quantity: 2 }] }, viewer)).status).toBe(200)
    const split = await post(group + '/split', {
      fulfilment: 'pickup', storeTipCents: 125, notes: 'Private pickup note',
      deliveryAddressToken: 'secret-address', pins: { other: 'untrusted-pin' },
    }, HOST)
    expect(split.status).toBe(200)
    expect(JSON.stringify(split.body)).not.toContain('Private pickup note')
    database.connection().query('UPDATE products SET name = ?, price = ? WHERE id = ?').run('New menu', 1900, side)
    const path = group + '/split/mine'
    expect((await get(path)).status).toBe(403)
    const res = await route.handleRequest(new Request('http://localhost' + path, { headers: ANA }))
    expect(res.headers.get('cache-control')).toContain('no-store')
    const guest = (await read(res)).body.data
    expect(guest.share).toMatchObject({ status: 'pending', subtotalCents: 800 })
    expect(guest.items).toMatchObject([{ name: 'A Side', quantity: 2, unitPriceCents: 400, totalCents: 800 }])
    expect((await get(group + '/split', ANA)).status).toBe(404)
    expect((await get(group + '/split')).status).toBe(404)
    expect(guest.receipt).toBeNull()
    expect(guest).toMatchObject({ isHost: false, status: 'locked', canReopen: false, hasCard: false, trackingToken: null })
    expect(guest.diners).toEqual([
      { rowKey: expect.any(String), name: 'Same name', mine: false, status: 'pending' },
      { rowKey: expect.any(String), name: 'Same name', mine: true, status: 'pending' },
    ])
    expect(guest.diners[0].rowKey).not.toBe(guest.diners[1].rowKey)
    expect(guest.items[0].rowKey).toBeString()
    expect((await get(path, ANA)).body.data.items[0].rowKey).toBe(guest.items[0].rowKey)
    const invitation = await get(group + '?business=a-shop', ANA)
    expect(invitation.body.data.split).toBe(true)
    const native = group + '/split/' + guest.share.uuid + '/native'
    expect(await post(native, { visitorToken: ANA['x-visitor'] }, HOST)).toMatchObject({
      status: 403,
      body: { code: 'group_payment_not_yours', message: 'Only the diner can start this payment.' },
    })
    const handoff = await post(native, {}, ANA)
    expect(handoff.status).toBe(200)
    const token = handoff.body.data.path.split('#')[1]
    expect(readNativePayment(token)).toBeNull()
    expect(readNativeGroupPayment(token)).toMatchObject({ code, shareUuid: guest.share.uuid })
    expect(readNativeGroupPayment(token, Date.now() + 1800001)).toBeNull()
    expect(readNativeGroupPayment('x' + token)).toBeNull()
    expect((await post('/payment/native/confirm', { token, transactionId: 'pi_unbound' }, HOST)).status).toBe(409)
    const cardPath = group + '/split/' + guest.share.uuid + '/card'
    expect((await post(cardPath, { visitorToken: ANA['x-visitor'] }, HOST)).status).toBe(403)
    expect((await post(cardPath, { cancel: true }, HOST)).status).toBe(403)
    expect((await post(group + '/split/place', { paid: true }, ANA)).status).toBe(409)
    expect((await post(group + '/split/place', { paid: true }, HOST)).status).toBe(409)
    assertDatabaseCount('orders', 0)
    expect(guest).not.toHaveProperty('checkout')
    expect(JSON.stringify(guest)).not.toContain('Private pickup note')
    const host = (await get(path, HOST)).body.data
    expect(host).toMatchObject({ isHost: true, canReopen: true })
    expect(host.checkout).toMatchObject({ fulfilment: 'pickup', storeTipCents: 125, notes: 'Private pickup note' })
    expect(host.items).toMatchObject([{ name: 'A Dish' }])
    expect(host.items[0].rowKey).not.toBe(guest.items[0].rowKey)
    expect(host.diners.map((diner: any) => diner.rowKey)).toEqual(guest.diners.map((diner: any) => diner.rowKey))
    expect(JSON.stringify(guest)).not.toContain(host.share.uuid)
    expect(JSON.stringify(host)).not.toContain(guest.share.uuid)
    const saved = JSON.stringify(database.connection().query('SELECT * FROM group_checkouts').all())
    for (const secret of [HOST['x-visitor'], ANA['x-visitor'], 'secret-address', 'untrusted-pin'])
      expect(saved).not.toContain(secret)
    expect((await post(group + '/status', { status: 'open' }, HOST)).status).toBe(200)
    assertDatabaseCount('group_checkouts', 0)
    expect((await get(path, ANA)).status).toBe(404)
  })

  test('the group splits the checkout quote, freezes its dishes and returns to host payment only before settlement', async () => {
    const { dish, side } = shop()
    const code = (await post('/groups', { businessSlug: 'a-shop', name: 'Chris' }, HOST)).body.data.code
    const group = '/groups/' + code
    const lines = { name: 'Chris', lines: [{ productId: dish, quantity: 1 }] }
    const added = await post(group + '/lines', lines, HOST)
    const id = added.body.data.members[0].lines[0].id
    await post(group + '/lines', { name: 'Ana', lines: [{ productId: side, quantity: 2 }] }, ANA)
    const input = { businessSlug: 'a-shop', fulfilment: 'pickup', groupCode: code, storeTipCents: 125 }
    const quote = (await post('/orders/quote', input, HOST)).body.data
    expect((await post(group + '/split', input, ANA)).status).toBe(403)
    expect((await post(group + '/split', { ...input, taxCents: 500 }, HOST)).status).toBe(422)
    expect((await post(group + '/split', { ...input, expectedTotalCents: quote.totalCents + 1 }, HOST)).status).toBe(409)
    const split = await post(group + '/split', { ...input, expectedTotalCents: quote.totalCents }, HOST)
    expect(split.status).toBe(200)
    expect(split.body.data.totalCents).toBe(quote.totalCents)
    expect(split.body.data.shares).toHaveLength(2)
    const share = split.body.data.shares[0]
    expect((await post(group + '/split/' + share.uuid + '/paid', {}, HOST)).status).toBe(422)
    expect((await get(group + '/split', HOST)).body.data.paidCents).toBe(0)
    expect((await post(group + '/lines', lines, HOST)).status).toBe(409)
    expect((await post(group + '/lines/' + id + '/remove', {}, HOST)).status).toBe(409)
    expect((await post('/orders', input, HOST)).body.code).toBe('group_unavailable')
    assertDatabaseCount('orders', 0)
    expect((await post(group + '/status', { status: 'open' }, HOST)).status).toBe(200)
    expect((await get(group + '/split', HOST)).body.data).toMatchObject({ paymentMode: 'host', shares: [] })
    expect((await post('/orders', input, HOST)).status).toBe(201)
    assertDatabaseCount('orders', 1)
  })

  test('a host takes a guest\'s line out, and a browser with no identity starts nothing', async () => {
    const { dish } = shop()
    const code = (await post('/groups', { businessSlug: 'a-shop', name: 'Chris' }, HOST)).body.data.code as string
    const ana = await post(`/groups/${code}/lines`, { name: 'Ana', lines: [{ productId: dish, quantity: 1 }] }, ANA)
    const lineId = ana.body.data.members[0].lines[0].id

    expect((await post(`/groups/${code}/lines/${lineId}/remove`, {}, HOST)).body.data.lineCount).toBe(0)
    expect((await post('/groups', { businessSlug: 'a-shop', name: 'Nobody' })).status).toBe(401)
    assertDatabaseCount('group_orders', 1)
  })
})
