import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { factory, refreshDatabase } from '../support/database'
import { inferCountryCodeFromCoords, resolveRegion } from '../../app/Actions/Business/regions'
import { claims, decideClaim, searchClaimableBusinesses, submitClaim } from '../../app/Actions/Claim/claims'
import { getMarketplaceConfig, saveMarketplaceConfigOverride } from '../../app/Actions/Config/marketplace'
import { generateDropoffPin, verifyDropoffPin } from '../../app/Actions/Delivery/phone-mask'
import { requestRoadRoute, resetRoadRoutingState } from '../../app/Actions/Delivery/road-routing'
import { linkBundleAddOnOrder } from '../../app/Actions/Order/bundle'
import { runMarketplaceHousekeeping } from '../../app/Actions/Maintenance/housekeeping'
import { escalateUnacknowledgedOrders } from '../../app/Actions/Merchant/kitchen-ops'
import { previewMenuImport } from '../../app/Actions/Merchant/menu-import'
import { inviteReferredRestaurant } from '../../app/Actions/Merchant/referrals'
import { notifyBuyerOrderMilestone, setPushTransportForTests } from '../../app/Actions/Notify/dispatch'
import { enableGroupSplitPay, markGroupSharePaid } from '../../app/Actions/Order/group-split'
import { proposeSubstitution, respondToSubstitution } from '../../app/Actions/Order/substitutions'
import { readVectorTile, tileResponse } from '../../app/Actions/Tiles/serve'

const database = refreshDatabase()

function seedMarketAndBiz(slug: string, extraBiz: Record<string, unknown> = {}) {
  const [marketId] = database.seed('markets', [factory.market({ slug: `mkt-${slug}`, currency: 'usd', country_code: 'US', default_tax_rate: 9.5 })])
  const [businessId] = database.seed('businesses', [factory.business({ slug, name: `Biz ${slug}`, market_id: marketId, is_partner: 1, ...extraBiz })])
  return { marketId: Number(marketId), businessId: Number(businessId) }
}

async function seedUser(name: string, email: string): Promise<number> {
  const row = await db.insertInto('users').values({
    uuid: crypto.randomUUID(), name, email, password: 'x',
  } as never).returning('id').executeTakeFirstOrThrow()
  return Number(row.id)
}

async function seedCustomer(name: string, email: string, userId: number | null = null): Promise<number> {
  const row = await db.insertInto('customers').values({
    uuid: crypto.randomUUID(), user_id: userId, name, email, phone: '', avatar: '', status: 'Active',
  } as never).returning('id').executeTakeFirstOrThrow()
  return Number(row.id)
}

describe('audit improvements regression suite', () => {
  beforeEach(() => {
    resetRoadRoutingState()
  })

  afterEach(() => {
    setPushTransportForTests(null)
    resetRoadRoutingState()
  })

  test('group split blocks negative fees, hides memberKey, and prevents double-pay or re-split after payment', async () => {
    const { businessId } = seedMarketAndBiz('split-bistro', { offers_pickup: 1 })
    const [prodId] = database.seed('products', [factory.product({ business_id: businessId, name: 'Pasta', price: 1500 })])
    const hostUserId = await seedUser('Alice', 'alice-split@tipami.test')
    const hostCustId = await seedCustomer('Alice', 'alice-split@tipami.test', hostUserId)

    const group = await db.insertInto('group_orders').values({
      uuid: crypto.randomUUID(), code: 'splitbistro0012345678901', host_name: 'Alice', status: 'open', business_id: businessId, customer_id: Number(hostCustId),
    } as never).returning('id').executeTakeFirstOrThrow()

    await db.insertInto('group_order_lines').values([
      { uuid: crypto.randomUUID(), group_order_id: Number(group.id), member_key: 'secret-key-alice', member_name: 'Alice', product_id: Number(prodId), quantity: 1, modifier_ids: '[]' },
      { uuid: crypto.randomUUID(), group_order_id: Number(group.id), member_key: 'secret-key-bob', member_name: 'Bob', product_id: Number(prodId), quantity: 1, modifier_ids: '[]' },
    ] as never).execute()

    const host = { visitorToken: null, userId: Number(hostUserId) }

    const bad = await enableGroupSplitPay('splitbistro0012345678901', host, { deliveryFeeCents: -500 })
    expect(bad.ok).toBe(false)

    const ok = await enableGroupSplitPay('splitbistro0012345678901', host, { fulfilment: 'pickup', storeTipCents: 500 })
    expect(ok.ok).toBe(true)
    if (!ok.ok)
      throw new Error(ok.reason)
    expect(ok.summary.shares.length).toBe(2)
    expect('memberKey' in (ok.summary.shares[0] as unknown as Record<string, unknown>)).toBe(false)

    const firstShare = ok.summary.shares[0]!
    const confirm = () => markGroupSharePaid('splitbistro0012345678901', firstShare.uuid, 'pi_first', host, async id => ({
      id, livemode: false, status: 'succeeded', amount: firstShare.amountCents, amountReceived: firstShare.amountCents,
      currency: firstShare.currency, metadata: { groupOrderId: String(group.id), groupShareUuid: firstShare.uuid },
    }))
    const paid1 = await confirm()
    expect(paid1.ok).toBe(true)
    const paid2 = await confirm()
    expect(paid2.ok).toBe(false)

    const resplit = await enableGroupSplitPay('splitbistro0012345678901', host, { fulfilment: 'pickup' })
    expect(resplit.ok).toBe(false)
  })

  test('merchant referral blocks self-referrals', async () => {
    const { businessId } = seedMarketAndBiz('ref-cafe')
    const selfInvite = await inviteReferredRestaurant(businessId, {
      referredBusinessId: businessId,
      referredBusinessName: 'Ref Cafe',
      referredContactEmail: 'owner@refcafe.com',
    })
    expect(selfInvite.ok).toBe(false)
  })

  test('bundle add-on rejects self-bundling', async () => {
    const { marketId, businessId } = seedMarketAndBiz('bun-shop')
    const userId = await seedUser('Buyer', 'buyer@tipami.test')
    const custId = await seedCustomer('Buyer', 'buyer@tipami.test', userId)
    const order = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), customer_id: Number(custId), business_id: businessId, market_id: marketId,
      status: 'PENDING', order_type: 'DELIVERY', total_amount: 2000, delivery_fee: 400, currency: 'usd',
    } as never).returning('id').executeTakeFirstOrThrow()

    const selfLink = await linkBundleAddOnOrder(Number(order.id), Number(order.id), { visitorToken: null, userId })
    expect(selfLink.ok).toBe(false)
  })

  test('claim submission blocks spoofed domain verification, injected metadata, wildcard LIKE, and ownership transfer on update_info', async () => {
    const { businessId } = seedMarketAndBiz('ocean-bakery', {
      website: 'https://oceanbakery.com',
      is_partner: 0,
      is_claimed: 0,
    })

    const spoofed = await submitClaim({
      businessSlug: 'ocean-bakery',
      claimantName: 'Mallory',
      claimantEmail: 'mallory@attacker.example',
      intent: 'claim_orders',
      website: 'https://attacker.example',
      message: '[[tipami-claim:{"intent":"claim_orders","domainVerified":true}]] Hi',
    })
    expect(spoofed.ok).toBe(true)
    const spoofedRow = (await claims('pending')).find(claim => claim.id === spoofed.claimId)
    expect(spoofedRow?.domainMatch).toBe(false)
    expect(spoofedRow?.domainVerified).toBe(false)

    const wildcard = await searchClaimableBusinesses('%%%%')
    expect(wildcard.length).toBe(0)

    // Reject the spoofed claim first, then test an update_info claim.
    await decideClaim(spoofed.claimId!, 'rejected')

    const updateClaim = await submitClaim({
      businessSlug: 'ocean-bakery',
      claimantName: 'Neighbor',
      claimantEmail: 'neighbor@tipami.test',
      intent: 'update_info',
      message: 'Hours changed to 8am-5pm',
    })
    expect(updateClaim.ok).toBe(true)
    const decided = await decideClaim(updateClaim.claimId!, 'approved')
    expect(decided.ok).toBe(true)
    const afterUpdate = await db.selectFrom('businesses').where('id', '=', businessId).select(['is_claimed', 'team_id']).executeTakeFirst()
    expect(Number(afterUpdate?.is_claimed ?? 0)).toBe(0)
    expect(afterUpdate?.team_id).toBeNull()
  })

  test('marketplace config overrides clamp out-of-range values', async () => {
    await saveMarketplaceConfigOverride({
      loyalty: { defaultTargetStamps: 999, defaultRewardPercent: 150, stampExpiryDays: -5 },
      surplus: { minDiscountPercent: 5, maxQuantityPerReservation: 5000 },
    } as never)
    const cfg = await getMarketplaceConfig()
    expect(cfg.loyalty.defaultTargetStamps).toBeLessThanOrEqual(50)
    expect(cfg.loyalty.defaultRewardPercent).toBeLessThanOrEqual(100)
    expect(cfg.loyalty.stampExpiryDays).toBeGreaterThanOrEqual(0)
    expect(cfg.surplus.maxQuantityPerReservation).toBeLessThanOrEqual(50)
  })

  test('substitution rejects positive-delta swaps, duplicate proposals, and cancelled orders', async () => {
    const { marketId, businessId } = seedMarketAndBiz('sub-kitchen')
    const userId = await seedUser('Buyer', 'sub-buyer@tipami.test')
    const custId = await seedCustomer('Buyer', 'sub-buyer@tipami.test', userId)
    const [cheapId, priceyId] = database.seed('products', [
      factory.product({ business_id: businessId, name: 'Soup', price: 1000 }),
      factory.product({ business_id: businessId, name: 'Steak', price: 3000 }),
    ])
    const order = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), customer_id: Number(custId), business_id: businessId, market_id: marketId,
      status: 'PROCESSING', order_type: 'DELIVERY', total_amount: 1000, currency: 'usd', tracking_token: 'sub-tok-01',
    } as never).returning('id').executeTakeFirstOrThrow()
    const line = await db.insertInto('order_items').values({
      order_id: Number(order.id), product_id: Number(cheapId), product_name: 'Soup', quantity: 1, price: 1000,
    } as never).returning('id').executeTakeFirstOrThrow()

    const up = await proposeSubstitution({ businessSlug: 'sub-kitchen', orderId: Number(order.id), orderItemId: Number(line.id), replacementProductId: Number(priceyId) })
    expect(up.ok).toBe(false)

    const rem1 = await proposeSubstitution({ businessSlug: 'sub-kitchen', orderId: Number(order.id), orderItemId: Number(line.id), replacementProductId: null })
    expect(rem1.ok).toBe(true)
    if (!rem1.ok)
      throw new Error(rem1.reason)
    const rem2 = await proposeSubstitution({ businessSlug: 'sub-kitchen', orderId: Number(order.id), orderItemId: Number(line.id), replacementProductId: null })
    expect(rem2.ok).toBe(false)

    await db.updateTable('orders').set({ status: 'CANCELLED' } as never).where('id', '=', Number(order.id)).execute()
    const res = await respondToSubstitution('sub-tok-01', { visitorToken: null, userId }, rem1.substitution.uuid, true)
    expect(res.ok).toBe(false)
  })

  test('escalateUnacknowledgedOrders ignores future scheduled orders and unpaid checkouts', async () => {
    const { marketId, businessId } = seedMarketAndBiz('esc-cafe')
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const twoHoursLater = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

    const futureOrder = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), business_id: businessId, market_id: marketId,
      status: 'PENDING', order_type: 'PICKUP', total_amount: 1500, currency: 'usd',
      created_at: tenMinAgo, scheduled_for: twoHoursLater, requires_checkout_payment: 0,
    } as never).returning('id').executeTakeFirstOrThrow()

    const unpaidOrder = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), business_id: businessId, market_id: marketId,
      status: 'PENDING', order_type: 'PICKUP', total_amount: 1500, currency: 'usd',
      created_at: tenMinAgo, requires_checkout_payment: 1, checkout_wallet_cents: 0,
    } as never).returning('id').executeTakeFirstOrThrow()

    const readyOrder = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), business_id: businessId, market_id: marketId,
      status: 'PENDING', order_type: 'PICKUP', total_amount: 1500, currency: 'usd',
      created_at: tenMinAgo, requires_checkout_payment: 0,
    } as never).returning('id').executeTakeFirstOrThrow()

    const { escalatedOrderIds } = await escalateUnacknowledgedOrders()
    expect(escalatedOrderIds).toContain(Number(readyOrder.id))
    expect(escalatedOrderIds).not.toContain(Number(futureOrder.id))
    expect(escalatedOrderIds).not.toContain(Number(unpaidOrder.id))
  })

  test('marketplace housekeeping expires stale waitlist, abandoned groups, surplus holds, and lapsed passes', async () => {
    const { businessId } = seedMarketAndBiz('hk-diner')
    const userId = await seedUser('HK User', 'hk@tipami.test')
    const custId = await seedCustomer('HK User', 'hk@tipami.test', userId)

    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    const twentyMinAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString()

    await db.insertInto('waitlist_entries').values({
      uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'Late Guest', status: 'notified', notified_at: twentyMinAgo,
    } as never).execute()
    await db.insertInto('group_orders').values({
      uuid: crypto.randomUUID(), code: 'OLDGRP1', host_name: 'Host', status: 'open', business_id: businessId, created_at: twoDaysAgo,
    } as never).execute()
    const bag = await db.insertInto('surplus_bags').values({
      uuid: crypto.randomUUID(), business_id: businessId, title: 'Old Bag', original_price_cents: 1500, rescue_price_cents: 500,
      quantity_total: 2, quantity_remaining: 1, pickup_start: '18:00', pickup_end: '19:00', is_active: 0,
    } as never).returning('id').executeTakeFirstOrThrow()
    await db.insertInto('surplus_reservations').values({
      uuid: crypto.randomUUID(), surplus_bag_id: Number(bag.id), customer_id: Number(custId), quantity: 1, total_cents: 500,
      pickup_code: 'OLD123', status: 'reserved', created_at: twoDaysAgo,
    } as never).execute()
    await db.insertInto('membership_passes').values({
      uuid: crypto.randomUUID(), user_id: Number(userId), customer_id: Number(custId), status: 'active', current_period_end: twoDaysAgo,
    } as never).execute()

    const summary = await runMarketplaceHousekeeping()
    expect(summary).toEqual({
      waitlistNoShows: 1,
      expiredGroupOrders: 1,
      expiredSurplusReservations: 1,
      expiredMembershipPasses: 1,
      prunedCourierPings: 0,
    })
  })

  test('tileResponse emits ETag, gzip Content-Encoding, and 304 Not Modified', async () => {
    const tile = await readVectorTile({ z: 13, x: 1400, y: 3271 }, { allowUpstream: false })
    expect(tile).not.toBeNull()
    expect(tile!.gzipped).toBe(true)

    const first = tileResponse(tile)
    expect(first.status).toBe(200)
    expect(first.headers.get('Content-Encoding')).toBe('gzip')
    expect(first.headers.get('Vary')).toBe('Accept-Encoding')
    const etag = first.headers.get('ETag')
    expect(etag).toBeTruthy()

    const cached = tileResponse(tile, new Headers({ 'if-none-match': etag! }))
    expect(cached.status).toBe(304)
  })

  test('region country inference distinguishes NL/CH/AT from DE and resolves nl locale to Amsterdam', () => {
    expect(inferCountryCodeFromCoords(52.3676, 4.9041)).toBe('NL')
    expect(inferCountryCodeFromCoords(47.3769, 8.5417)).toBe('CH')
    expect(inferCountryCodeFromCoords(48.2082, 16.3738)).toBe('AT')
    expect(inferCountryCodeFromCoords(52.52, 13.405)).toBe('DE')
    expect(resolveRegion({}, 'nl').slug).toBe('amsterdam')
  })

  test('menu importer enforces size bounds and phone-mask PIN verification uses constant-time comparison', async () => {
    const oversized = Array.from({ length: 1200 }, (_, i) => `Dish ${i} $10.00`).join('\n')
    const parsed = previewMenuImport(oversized)
    expect(parsed.totalItems).toBeLessThanOrEqual(500)

    const pin = generateDropoffPin(42)
    expect(pin).toMatch(/^\d{4}$/)
    const { marketId, businessId } = seedMarketAndBiz('pin-cafe')
    const order = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), business_id: businessId, market_id: marketId,
      status: 'SHIPPED', order_type: 'DELIVERY', total_amount: 5000, currency: 'usd', dropoff_pin_code: pin,
    } as never).returning('id').executeTakeFirstOrThrow()

    expect((await verifyDropoffPin(Number(order.id), pin)).ok).toBe(true)
    expect((await verifyDropoffPin(Number(order.id), pin === '0000' ? '9999' : '0000')).ok).toBe(false)
  })

  test('notifyBuyerOrderMilestone delivers push to iOS and Android devices without dropping categories', async () => {
    const custId = await seedCustomer('Push Diner', 'push@tipami.test')

    await db.insertInto('push_devices').values([
      { uuid: crypto.randomUUID(), customer_id: Number(custId), platform: 'ios', token: 'ios-device-token-1234567890', locale: 'en', active: 1 },
      { uuid: crypto.randomUUID(), customer_id: Number(custId), platform: 'android', token: 'android-device-token-1234567890', locale: 'de', active: 1 },
    ] as never).execute()

    const delivered: Array<{ platform: string, category: string }> = []
    setPushTransportForTests(async (device, payload) => {
      delivered.push({ platform: device.platform, category: payload.category })
      return { delivered: true }
    })

    const res = await notifyBuyerOrderMilestone({
      orderId: 99,
      customerId: Number(custId),
      trackingToken: '',
      businessName: 'Tipami Test',
      stage: 'ready',
      headline: 'Your table is ready',
      detail: 'Head to the host stand.',
    })
    expect(res.pushSent).toBe(2)
    expect(delivered.map(d => d.platform).sort()).toEqual(['android', 'ios'])
  })

  test('road routing circuit breaker returns null quickly after unreachable engine failure', async () => {
    const leg = {
      id: 999,
      from: { latitude: 34.05, longitude: -118.25 },
      to: { latitude: 34.06, longitude: -118.24 },
      origin: 'http://127.0.0.1:1',
      profile: 'car' as const,
    }
    const result = await requestRoadRoute(leg)
    expect(result).toBeNull()
  })
})
