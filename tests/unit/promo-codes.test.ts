import { describe, expect, test } from 'bun:test'
import { evaluateRestaurantPromo, recordPromoRedemption, redeemPromo, releasePromoRedemption, resolvePromo } from '../../app/Actions/Order/promo'
import { factory, refreshDatabase } from '../support/database'

/*
 * A restaurant's promo code, from the code a buyer types to the use it
 * counts. Pricing what a code takes off is tested with checkout; this is the
 * part that says whether a code applies at all, to whom, and how often.
 */

const database = refreshDatabase()
const LA = 'America/Los_Angeles'

function seedBusiness(): number {
  const [marketId] = database.seed('markets', [factory.market({ slug: `market-${crypto.randomUUID().slice(0, 8)}` })])
  return database.seed('businesses', [factory.business({ slug: `kitchen-${crypto.randomUUID().slice(0, 8)}`, market_id: marketId, is_partner: 1 })])[0]!
}

function coupon(businessId: number, fields: Record<string, unknown> = {}): number {
  return database.seed('coupons', [{
    uuid: crypto.randomUUID(), business_id: businessId, code: `CODE${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
    discount_type: 'fixed_amount', discount_value: 500, is_active: 1, status: 'Active', usage_count: 0, ...fields,
  }])[0]!
}

function customer(): number {
  return database.seed('customers', [{ name: 'Buyer', email: `${crypto.randomUUID()}@example.invalid`, avatar: '' }])[0]!
}

function order(businessId: number, customerId: number, fields: Record<string, unknown> = {}): number {
  return database.seed('orders', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED', order_type: 'DELIVERY',
    total_amount: 2000, currency: 'USD', tracking_token: crypto.randomUUID(), delivery_address: '', ...fields,
  }])[0]!
}

function usageCount(couponId: number): number {
  return (database.connection().query('SELECT usage_count FROM coupons WHERE id = ?').get(couponId) as { usage_count: number }).usage_count
}

const now = new Date('2026-06-15T19:00:00Z')

describe('looking up a code', () => {
  test('an empty code is no promo at all, not a rejection', async () => {
    expect(await resolvePromo('  ', seedBusiness(), 2000, now, LA)).toEqual({ ok: true, promo: null })
  })

  test('finds the code whatever case and spacing the buyer typed, and only at its own restaurant', async () => {
    const businessId = seedBusiness()
    const id = coupon(businessId, { code: 'SUMMER10' })

    expect(await resolvePromo(' summer10 ', businessId, 2000, now, LA)).toEqual({
      ok: true, promo: { couponId: id, code: 'SUMMER10', discount: { type: 'fixed_amount', value: 500, maxCents: null } },
    })
    expect(await resolvePromo('SUMMER10', seedBusiness(), 2000, now, LA)).toMatchObject({ ok: false, rejection: 'unknown' })
  })

  test('says why a code does not apply, in words the buyer reads', async () => {
    const businessId = seedBusiness()
    coupon(businessId, { code: 'OFF', is_active: 0 })
    coupon(businessId, { code: 'OVER', end_date: '2026-06-01 00:00:00' })
    coupon(businessId, { code: 'GONE', usage_limit: 2, usage_count: 2 })
    coupon(businessId, { code: 'BIG', min_order_amount: 2500 })

    expect(await resolvePromo('OFF', businessId, 2000, now, LA)).toMatchObject({ ok: false, rejection: 'unknown' })
    expect(await resolvePromo('OVER', businessId, 2000, now, LA)).toMatchObject({ ok: false, rejection: 'expired' })
    expect(await resolvePromo('GONE', businessId, 2000, now, LA)).toMatchObject({ ok: false, rejection: 'used_up' })
    const minimum = await resolvePromo('BIG', businessId, 2000, now, LA)
    expect(minimum).toMatchObject({ ok: false, rejection: 'below_minimum' })
    expect(minimum.ok ? '' : minimum.reason).toContain('$25.00')
    const euro = await resolvePromo('BIG', businessId, 2000, now, LA, undefined, 'eur')
    expect(euro).toMatchObject({ ok: false, rejection: 'below_minimum', minimumCents: 2500, currency: 'eur' })
    expect(euro.ok ? '' : euro.reason).toContain('€25.00')
    for (const rejection of [await resolvePromo('OFF', businessId, 2000, now, LA), minimum])
      expect(rejection.ok ? '' : rejection.reason).not.toMatch(/^checkout\./)
  })
})

describe('a code limited to dates', () => {
  const code = { id: 1, code: 'DAY', is_active: 1, discount_type: 'fixed_amount', discount_value: 100 }

  test('runs from the start of its first day to the end of its last, in the restaurant\'s time zone', () => {
    const window = { ...code, start_date: '2026-06-15', end_date: '2026-06-15' }

    // 00:30 on the 15th in Los Angeles is 07:30 UTC; 23:30 there is 06:30 UTC on the 16th.
    expect(evaluateRestaurantPromo(window, 2000, new Date('2026-06-15T07:30:00Z'), LA).ok).toBe(true)
    expect(evaluateRestaurantPromo(window, 2000, new Date('2026-06-16T06:30:00Z'), LA).ok).toBe(true)
    expect(evaluateRestaurantPromo(window, 2000, new Date('2026-06-15T06:59:59Z'), LA)).toMatchObject({ ok: false, reason: 'expired' })
    expect(evaluateRestaurantPromo(window, 2000, new Date('2026-06-16T07:00:00Z'), LA)).toMatchObject({ ok: false, reason: 'expired' })

    // The same calendar day in Berlin is a different stretch of time.
    expect(evaluateRestaurantPromo(window, 2000, new Date('2026-06-14T22:30:00Z'), 'Europe/Berlin').ok).toBe(true)
    expect(evaluateRestaurantPromo(window, 2000, new Date('2026-06-15T22:30:00Z'), 'Europe/Berlin')).toMatchObject({ ok: false, reason: 'expired' })
  })

  test('keeps an exact instant exactly', () => {
    const timed = { ...code, end_date: '2026-06-15T12:00:00.000Z' }
    expect(evaluateRestaurantPromo(timed, 2000, new Date('2026-06-15T11:59:59Z'), LA).ok).toBe(true)
    expect(evaluateRestaurantPromo(timed, 2000, new Date('2026-06-15T12:00:01Z'), LA)).toMatchObject({ ok: false, reason: 'expired' })
  })

  test('treats the minimum as information before there is a basket', () => {
    expect(evaluateRestaurantPromo({ ...code, min_order_amount: 5000 }, null, now, LA).ok).toBe(true)
    expect(evaluateRestaurantPromo({ ...code, min_order_amount: 5000 }, 4999, now, LA)).toMatchObject({ ok: false, reason: 'below_minimum', minimumCents: 5000 })
  })
})

describe('a code limited per customer', () => {
  test('counts every identity of the same buyer, and the address the order is going to', async () => {
    const businessId = seedBusiness()
    const couponId = coupon(businessId, { code: 'ONCE', per_customer_limit: 1 })
    const buyer = customer()
    const used = order(businessId, buyer, { delivery_address: '12 Ocean Ave, Santa Monica' })
    await recordPromoRedemption(couponId, used, buyer, null)

    expect(await resolvePromo('ONCE', businessId, 2000, now, LA, { customerIds: [buyer], userId: null }))
      .toMatchObject({ ok: false, rejection: 'customer_limit' })

    // A fresh browser is a new customer row, but the same door.
    const stranger = customer()
    expect(await resolvePromo('ONCE', businessId, 2000, now, LA, { customerIds: [stranger], userId: null, deliveryAddress: ' 12 OCEAN AVE, Santa Monica ' }))
      .toMatchObject({ ok: false, rejection: 'customer_limit' })
    expect(await resolvePromo('ONCE', businessId, 2000, now, LA, { customerIds: [stranger], userId: null, deliveryAddress: '40 Main St' }))
      .toMatchObject({ ok: true })
  })

  test('gives a use back when its order is cancelled, once', async () => {
    const businessId = seedBusiness()
    const couponId = coupon(businessId, { code: 'BACK', per_customer_limit: 1, usage_limit: 5 })
    const buyer = customer()
    const placed = order(businessId, buyer)
    expect(await redeemPromo(couponId)).toBe(true)
    await recordPromoRedemption(couponId, placed, buyer, null)
    expect(usageCount(couponId)).toBe(1)

    await releasePromoRedemption(placed)
    await releasePromoRedemption(placed)

    expect(usageCount(couponId)).toBe(0)
    expect(await resolvePromo('BACK', businessId, 2000, now, LA, { customerIds: [buyer], userId: null })).toMatchObject({ ok: true })
  })
})

describe('counting a use', () => {
  test('stops at the limit, so two orders racing for the last use cannot both have it', async () => {
    const couponId = coupon(seedBusiness(), { usage_limit: 2, usage_count: 1 })

    const results = await Promise.all([redeemPromo(couponId), redeemPromo(couponId)])

    expect(results.sort()).toEqual([false, true])
    expect(usageCount(couponId)).toBe(2)
  })

  test('has no ceiling on a code without a limit', async () => {
    const couponId = coupon(seedBusiness(), { usage_limit: null })
    for (let i = 0; i < 3; i++)
      expect(await redeemPromo(couponId)).toBe(true)
    expect(usageCount(couponId)).toBe(3)
  })
})
