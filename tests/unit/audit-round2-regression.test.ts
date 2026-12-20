import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { db } from '@stacksjs/database/runtime'
import { DASHBOARD_ROUTE_GROUPS, resolveDashboardAccess } from '@stacksjs/router'
import dashboardConfig from '../../config/dashboard'
import CourierModel from '../../app/Models/Courier'
import DeliveryRouteModel from '../../app/Models/DeliveryRoute'
import CsaPlanModel from '../../app/Models/CsaPlan'
import BusinessReviewModel from '../../app/Models/BusinessReview'
import ReviewVoteModel from '../../app/Models/ReviewVote'
import { inferCountryCodeFromCoords } from '../../app/Actions/Business/regions'
import { recordBatch, recordPing } from '../../app/Actions/Courier/pings'
import { verifyDropoffPin } from '../../app/Actions/Delivery/phone-mask'
import { cancelTableReservation } from '../../app/Actions/Dine/reservations'
import { advanceWaitlistEntry } from '../../app/Actions/Dine/waitlist'
import { confirmMembershipCheckout } from '../../app/Actions/Loyalty/membership-pass'
import { registerPushDevice, unregisterPushDevice } from '../../app/Actions/Notify/dispatch'
import { enableGroupSplitPay, markGroupSharePaid } from '../../app/Actions/Order/group-split'
import { setGroupStatus } from '../../app/Actions/Order/group'
import { reportOrderIssue } from '../../app/Actions/Order/issues'
import { priceOrder } from '../../app/Actions/Order/pricing'
import { proposeSubstitution, respondToSubstitution } from '../../app/Actions/Order/substitutions'
import { publishTrackingChangeForStop } from '../../app/Actions/Order/tracking-stream'
import { connectAllocation } from '../../app/Actions/Payment/order-connect'
import { tileResponse } from '../../app/Actions/Tiles/serve'
import { runSqliteMaintenance } from '../../app/Jobs/MaintainSqliteDatabase'
import { resolveNativeRoute } from '../../resources/functions/native-desktop'
import { factory, refreshDatabase, testDatabasePath } from '../support/database'

const database = refreshDatabase()

function seedBiz(slug: string, extra: Record<string, unknown> = {}): number {
  const [marketId] = database.seed('markets', [factory.market({ slug: `mkt-${slug}`, currency: 'usd', country_code: 'US', default_tax_rate: 9.5 })])
  const [bizId] = database.seed('businesses', [factory.business({ slug, name: `Biz ${slug}`, market_id: marketId, is_partner: 1, ...extra })])
  return Number(bizId)
}

async function seedUser(email: string, name = 'Tester'): Promise<number> {
  const row = await db.insertInto('users').values({
    uuid: crypto.randomUUID(),
    name,
    email,
    password: 'x',
  } as never).returning('id').executeTakeFirstOrThrow()
  return Number(row.id)
}

async function seedCustomer(email: string, userId: number | null = null, name = 'Buyer'): Promise<number> {
  const row = await db.insertInto('customers').values({
    uuid: crypto.randomUUID(),
    user_id: userId,
    name,
    email,
    phone: '',
    avatar: '',
    total_spent: 0,
    last_order: '',
    status: 'Active',
  } as never).returning('id').executeTakeFirstOrThrow()
  return Number(row.id)
}

describe('Round 2 security, financial, maps, and ops regressions', () => {
  test('config/dashboard.ts explicitly gates every DASHBOARD_ROUTE_GROUPS prefix', () => {
    const resolved = resolveDashboardAccess(dashboardConfig.access)
    expect(resolved.unknown).toEqual([])
    for (const prefix of DASHBOARD_ROUTE_GROUPS) {
      const roles = resolved.roles.get(prefix)
      expect(roles && roles.length > 0).toBe(true)
    }
    expect(resolved.roles.get('/api/commerce')).toEqual(['admin'])
    expect(resolved.roles.get('/api/data')).toEqual(['admin'])
    expect(resolved.roles.get('/infrastructure')).toEqual(['admin'])
    expect(resolved.roles.get('/api/settings')).toEqual(['admin'])
    expect(resolved.roles.get('/payments')).toEqual(['admin'])
  })

  test('the public demo operator signs in to the dashboard but reaches none of its generic data surfaces', () => {
    const resolved = resolveDashboardAccess(dashboardConfig.access)
    // Every row of every model, the home feed naming new users, and error reports.
    for (const prefix of ['/models', '/dashboard', '/api/monitoring'])
      expect({ prefix, roles: resolved.roles.get(prefix) }).toEqual({ prefix, roles: ['admin'] })
    // The dashboard server admits anybody holding a role named in `access`.
    expect([...resolved.roles.values()].flat()).toContain('demo-operator')
    const sidebar = dashboardConfig.nav.flatMap(group => group.items)
    for (const item of sidebar.filter(entry => entry.href.startsWith('/models')))
      expect({ href: item.href, roles: item.roles }).toEqual({ href: item.href, roles: ['admin'] })
  })

  test('core operational models restrict auto-generated useApi routes to role:admin', () => {
    for (const model of [CourierModel, DeliveryRouteModel, CsaPlanModel, BusinessReviewModel, ReviewVoteModel]) {
      const mw = (model as any).traits?.useApi?.middleware ?? []
      expect(mw).toContain('auth')
      expect(mw).toContain('role:admin')
    }
  })

  test('priceOrder with Membership Pass recalculates tax and split so Connect allocation succeeds', () => {
    const pricing = priceOrder({
      lines: [{ unitPriceCents: 2400, quantity: 1, modifiers: [] }],
      fulfilment: 'delivery',
      distanceMeters: 2500,
      taxRatePercent: 8.5,
      taxMode: 'exclusive',
      platformFeePercent: 10,
      tipCents: 400,
      storeTipCents: 100,
      merchantDelivery: false,
      deliverySpeed: 'priority',
      passWaiver: {
        active: true,
        minOrderCents: 1500,
        waiveServiceFee: true,
        serviceFeeDiscountPercent: 100,
        waivePriorityFee: true,
      },
    })

    expect(pricing.membershipSavingsCents).toBeGreaterThan(0)
    expect(pricing.split.platformCents).toBe(pricing.serviceFeeCents)
    const alloc = connectAllocation(pricing, 0)
    expect(alloc).not.toBeNull()
    expect(alloc!.merchant_cents + alloc!.platform_cents + alloc!.courier_cents + alloc!.tax_cents).toBe(pricing.totalCents)
  })

  test('a buyer cannot switch a Co-op Pass on by naming a Checkout Session Tipami did not open for them', async () => {
    const userA = await seedUser('pass-a@tipami.test')
    const confirmed = await confirmMembershipCheckout(userA, 'cs_test_someoneelsessession', {
      createCheckout: async () => { throw new Error('unused') },
      retrieveCheckout: async () => { throw new Error('must not reach Stripe') },
      retrieveSubscription: async () => { throw new Error('must not reach Stripe') },
      cancelAtPeriodEnd: async () => { throw new Error('unused') },
    })
    expect(confirmed).toMatchObject({ ok: false, status: 422 })
  })

  test('markGroupSharePaid verifies Stripe PaymentIntent and blocks unlocking/cancelling after payment', async () => {
    const bizId = seedBiz('split-r2', { offers_pickup: 1 })
    const [prodId] = database.seed('products', [factory.product({ business_id: bizId, name: 'Bowl', price: 1400 })])
    const hostUser = await seedUser('split-host@tipami.test', 'Host')
    const hostCustomer = await seedCustomer('split-host@tipami.test', hostUser, 'Host')
    const [groupId] = database.seed('group_orders', [{
      uuid: crypto.randomUUID(),
      code: 'splitr2code1234567890123',
      business_id: bizId,
      customer_id: hostCustomer,
      host_name: 'Host',
      status: 'open',
      payment_mode: 'host',
    }])
    database.seed('group_order_lines', [{
      uuid: crypto.randomUUID(),
      group_order_id: groupId,
      member_key: `c${hostCustomer}`,
      member_name: 'Host',
      product_id: prodId,
      quantity: 1,
      modifier_ids: '[]',
      notes: '',
    }])

    const split = await enableGroupSplitPay('splitr2code1234567890123', { visitorToken: null, userId: hostUser })
    expect(split.ok).toBe(true)
    if (!split.ok)
      return

    const share = split.summary.shares[0]!
    const unpaid = await markGroupSharePaid(
      'splitr2code1234567890123',
      share.uuid,
      'pi_unpaid_1',
      { visitorToken: null, userId: hostUser },
      async id => ({ id, livemode: false, status: 'requires_payment_method', amount: share.amountCents, amountReceived: 0, currency: 'usd' }),
    )
    expect(unpaid).toMatchObject({ ok: false, status: 422 })

    const metadata = { groupShareUuid: share.uuid, groupOrderId: String(groupId) }
    const intent = { livemode: false, status: 'succeeded', amount: share.amountCents, amountReceived: share.amountCents, currency: 'usd', metadata }
    const actor = { visitorToken: null, userId: hostUser }
    const code = 'splitr2code1234567890123'
    for (const patch of [
      { livemode: true }, { currency: 'eur' }, { amountReceived: share.amountCents - 1 },
      { amountReceived: share.amountCents + 1 }, { amount: share.amountCents + 1 },
      { metadata: {} }, { metadata: { ...metadata, groupShareUuid: 'another-share' } },
      { metadata: { ...metadata, groupOrderId: 'another-group' } },
    ]) {
      expect(await markGroupSharePaid(code, share.uuid, 'pi_wrong', actor, async id => ({ ...intent, ...patch, id })))
        .toMatchObject({ ok: false, status: 422 })
    }
    const paid = await markGroupSharePaid(code, share.uuid, 'pi_paid_1', actor, async id => ({ ...intent, id }))
    expect(paid.ok).toBe(true)

    const unlockAfterPaid = await setGroupStatus('splitr2code1234567890123', { visitorToken: null, userId: hostUser }, 'open')
    expect(unlockAfterPaid).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, actor, 'cancelled')).toMatchObject({ ok: false, status: 409 })
  })

  test('blocks self-serve issue credits and free substitution credits on unpaid orders', async () => {
    const bizId = seedBiz('unpaid-r2')
    const [prodId] = database.seed('products', [factory.product({ business_id: bizId, name: 'Tacos', price: 1500 })])
    const userId = await seedUser('unpaid-buyer@tipami.test')
    const customerId = await seedCustomer('unpaid-buyer@tipami.test', userId)

    const [unpaidOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      customer_id: customerId,
      status: 'DELIVERED',
      order_type: 'DINE_IN',
      subtotal_cents: 1500,
      total_amount: 1500,
      currency: 'usd',
      requires_checkout_payment: 1,
      checkout_wallet_cents: 0,
      tracking_token: 'aaaa1111bbbb2222cccc3333',
    }])
    const [itemId] = database.seed('order_items', [{
      order_id: unpaidOrderId,
      product_id: prodId,
      product_name: 'Tacos',
      price: 1500,
      quantity: 1,
    }])

    const issueRes = await reportOrderIssue('aaaa1111bbbb2222cccc3333', { visitorToken: null, userId }, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: Number(itemId), quantity: 1 }],
      preferCredit: true,
    })
    expect(issueRes).toMatchObject({ ok: false, status: 409 })

    await db.updateTable('orders').set({ status: 'PENDING' } as never).where('id', '=', Number(unpaidOrderId)).execute()
    const sub = await proposeSubstitution({ businessSlug: 'unpaid-r2', orderId: Number(unpaidOrderId), orderItemId: Number(itemId), replacementProductId: null })
    expect(sub.ok).toBe(true)
    if (!sub.ok)
      return
    const resp = await respondToSubstitution('aaaa1111bbbb2222cccc3333', { visitorToken: null, userId }, sub.substitution.uuid, true)
    expect(resp).toMatchObject({ ok: true, creditIssuedCents: 0 })
    const credits = await db.selectFrom('store_credits').where('order_id', '=', Number(unpaidOrderId)).selectAll().execute()
    expect(credits).toHaveLength(0)
  })

  test('verifyDropoffPin enforces 5-attempt lockout against brute force', async () => {
    const bizId = seedBiz('pin-r2')
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      status: 'OUT_FOR_DELIVERY',
      order_type: 'DELIVERY',
      total_amount: 9000,
      currency: 'usd',
      dropoff_pin_code: '4829',
      tracking_token: 'bbbb1111cccc2222dddd3333',
    }])

    for (let i = 0; i < 5; i++) {
      const bad = await verifyDropoffPin(Number(orderId), '0000')
      expect(bad.ok).toBe(false)
    }
    const lockedOut = await verifyDropoffPin(Number(orderId), '4829')
    expect(lockedOut).toMatchObject({ ok: false, locked: true })

    // A fresh worker with no in-memory state still rejects the correct code.
    const worker = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import { verifyDropoffPin } from './app/Actions/Delivery/phone-mask'
      const result = await verifyDropoffPin(${Number(orderId)}, '4829')
      if (!result.locked || result.ok) process.exit(1)
    `], {
      env: { ...process.env, DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: testDatabasePath() },
    })
    expect(worker.exitCode).toBe(0)
  })

  test('registerPushDevice protects kitchen and user tokens from hijacking and supports unregister', async () => {
    const bizId = seedBiz('push-r2')
    const userA = await seedUser('push-a@tipami.test')
    const userB = await seedUser('push-b@tipami.test')
    const token = 'a'.repeat(48)

    expect(await registerPushDevice({ token, platform: 'ios' })).toMatchObject({ ok: false })
    expect(await registerPushDevice({ token, platform: 'ios', businessId: bizId })).toMatchObject({ ok: true })
    expect(await registerPushDevice({ token, platform: 'ios', userId: userB })).toMatchObject({ ok: false })

    const userToken = 'b'.repeat(48)
    expect(await registerPushDevice({ token: userToken, platform: 'ios', userId: userA })).toMatchObject({ ok: true })
    expect(await registerPushDevice({ token: userToken, platform: 'ios', userId: userB })).toMatchObject({ ok: false })
    expect(await unregisterPushDevice({ token: userToken, platform: 'ios', userId: userA })).toMatchObject({ ok: true })
  })

  test('inferCountryCodeFromCoords classifies German NRW cities as DE', () => {
    expect(inferCountryCodeFromCoords(51.2562, 7.1508)).toBe('DE') // Wuppertal
    expect(inferCountryCodeFromCoords(51.9556, 7.0053)).toBe('DE') // Gescher
    expect(inferCountryCodeFromCoords(51.2277, 6.7735)).toBe('DE') // Dusseldorf
    expect(inferCountryCodeFromCoords(50.9375, 6.9603)).toBe('DE') // Cologne
    expect(inferCountryCodeFromCoords(52.3676, 4.9041)).toBe('NL') // Amsterdam
  })

  test('recordPing rejects physically impossible GPS teleportation spikes', async () => {
    const userId = await seedUser('courier-r2@tipami.test')
    const now = new Date(Date.now() - 5000).toISOString()
    const [courierId] = database.seed('couriers', [{
      uuid: crypto.randomUUID(),
      user_id: userId,
      name: 'Courier',
      phone: '555-0100',
      vehicle_number: 'ABC123',
      license: 'LIC123',
      status: 'active',
      latitude: 34.0195,
      longitude: -118.4912,
      last_ping_at: now,
    }])

    await recordPing(Number(courierId), { latitude: 37.7749, longitude: -122.4194, speed: 5 })
    const row = await db.selectFrom('couriers').where('id', '=', Number(courierId)).select(['latitude', 'longitude']).executeTakeFirst() as { latitude: number, longitude: number }
    expect(Math.abs(row.latitude - 34.0195)).toBeLessThan(0.01)
  })

  test('courier batch receipts count discarded jumps and acknowledge an already stored fix', async () => {
    const userId = await seedUser('courier-batch-receipts@tipami.test')
    const start = Date.now() - 10_000
    const [courierId] = database.seed('couriers', [{
      uuid: crypto.randomUUID(),
      user_id: userId,
      name: 'Courier',
      phone: '555-0101',
      vehicle_number: 'GPS123',
      license: 'GPS123',
      status: 'active',
      latitude: 34.0257,
      longitude: -118.4917,
      last_ping_at: new Date(start).toISOString(),
    }])
    const [routeId] = database.seed('delivery_routes', [{
      uuid: crypto.randomUUID(),
      courier_id: courierId,
      courier: 'Courier',
      vehicle: 'Bike',
      stops: 0,
      delivery_time: 15,
      total_distance: 2,
      last_active: start,
      started_at: new Date(start).toISOString(),
      status: 'active',
    }])
    const jump = { latitude: 34.0265, longitude: -118.4898, recordedAt: start + 1000 }
    const replay = { latitude: 34.0258, longitude: -118.4916, recordedAt: start + 2000 }

    expect(await recordBatch(Number(courierId), [jump, replay])).toMatchObject({ ok: true, accepted: 1, rejected: 1, refused: { discarded: 1 } })
    expect(await recordBatch(Number(courierId), [replay])).toMatchObject({ ok: true, accepted: 1, rejected: 0, refused: {} })

    const stored = await db.selectFrom('courier_pings').where('courier_id', '=', Number(courierId))
      .select(['delivery_route_id', 'recorded_at']).execute()
    expect(stored).toEqual([{ delivery_route_id: Number(routeId), recorded_at: new Date(replay.recordedAt).toISOString() }])
  })

  test('tileResponse matches weak ETags and comma-separated If-None-Match lists', () => {
    const sample = { bytes: new Uint8Array([1, 2, 3, 4]), gzipped: false, source: 'static' as const }
    const first = tileResponse(sample)
    const etag = first.headers.get('etag')!
    const weak304 = tileResponse(sample, new Headers({ 'if-none-match': `"other", W/${etag}` }))
    expect(weak304.status).toBe(304)
  })

  test('publishTrackingChangeForStop queues Live Activity pushes without an open SSE hub', async () => {
    const bizId = seedBiz('live-act-r2')
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      status: 'OUT_FOR_DELIVERY',
      order_type: 'DELIVERY',
      total_amount: 2000,
      currency: 'usd',
      tracking_token: 'cccc1111dddd2222eeee3333',
    }])
    const [routeId] = database.seed('delivery_routes', [{
      uuid: crypto.randomUUID(),
      courier: 'Runner',
      vehicle: 'Bike',
      stops: 1,
      delivery_time: 15,
      total_distance: 2,
      last_active: Date.now(),
      status: 'active',
    }])
    const [stopId] = database.seed('delivery_stops', [{
      uuid: crypto.randomUUID(),
      delivery_route_id: routeId,
      order_id: orderId,
      type: 'dropoff',
      sequence: 1,
      address: '123 Main',
      latitude: 34.02,
      longitude: -118.49,
      status: 'en_route',
    }])
    database.seed('order_activity_tokens', [{
      uuid: crypto.randomUUID(),
      order_id: orderId,
      token: 'abcdef0123456789abcdef0123456789',
      locale: 'en',
    }])

    await publishTrackingChangeForStop(Number(stopId))
    const queued = await db.selectFrom('jobs').where('queue', '=', 'order-activity').selectAll().execute()
    expect(queued.length).toBeGreaterThan(0)
  })

  test('reservation and waitlist state machines reject invalid terminal transitions', async () => {
    const bizId = seedBiz('dine-r2')
    const userId = await seedUser('dine-r2@tipami.test')
    const customerId = await seedCustomer('dine-r2@tipami.test', userId)
    const [resId] = database.seed('table_reservations', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      customer_id: customerId,
      guest_name: 'Guest',
      party_size: 2,
      reserved_date: '2026-12-20',
      time_slot: '19:00',
      confirmation_code: 'TIP-R201',
      status: 'completed',
    }])
    const cancelRes = await cancelTableReservation(Number(resId), { visitorToken: null, userId })
    expect(cancelRes).toMatchObject({ ok: false, status: 409 })

    const waitUuid = crypto.randomUUID()
    database.seed('waitlist_entries', [{
      uuid: waitUuid,
      business_id: bizId,
      customer_id: customerId,
      guest_name: 'Guest',
      party_size: 2,
      status: 'seated',
    }])
    const waitRes = await advanceWaitlistEntry('dine-r2', waitUuid, 'notified')
    expect(waitRes).toMatchObject({ ok: false, status: 409 })
  })

  test('resolveNativeRoute rejects foreign HTTP origins and prototype-polluting query keys', () => {
    expect(resolveNativeRoute('https://evil.example.com/places/foo', 'https://tipami.org/')).toBeNull()
    const valid = resolveNativeRoute('https://tipami.org/places/tacos?__proto__=bad&constructor=bad&day=1', 'https://tipami.org/')
    expect(valid?.screen).toBe('Place')
    expect(valid?.params.day).toBe('1')
    expect(Object.prototype.hasOwnProperty.call(valid?.params ?? {}, '__proto__')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(valid?.params ?? {}, 'constructor')).toBe(false)
  })

  test('runSqliteMaintenance executes PRAGMA optimize and WAL checkpoint cleanly', async () => {
    const result = await runSqliteMaintenance()
    expect(result.optimized).toBe(true)
    expect(result.checkpointed).toBe(true)
    expect(result.backupPath).toBeNull()
  })

  test('every job under app/Jobs exports a valid Job instance', async () => {
    const jobsDir = join(process.cwd(), 'app/Jobs')
    const files = readdirSync(jobsDir).filter(f => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThanOrEqual(14)
    for (const file of files) {
      const mod = await import(join(jobsDir, file))
      expect(mod.default).toBeDefined()
      expect(typeof mod.default.name).toBe('string')
      expect(typeof mod.default.handle).toBe('function')
    }
  })
})
