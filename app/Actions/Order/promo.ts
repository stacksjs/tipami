import type { PromoCodeRecord } from '@stacksjs/commerce/promo'
import type { Discount } from './pricing'
import { evaluatePromoEligibility, normalizePromoCode } from '@stacksjs/commerce/promo'
import { db } from '@stacksjs/database'
import { addDays, isCalendarDate, zonedTimeToUtc } from '@stacksjs/datetime'
import { t } from '../Locale/translate'
import { linkedBuyerCustomers } from './buyer-identity'

/**
 * A promo code, checked before anything is priced with it.
 *
 * Normalization and eligibility rules live in `@stacksjs/commerce/promo`; this
 * action scopes the lookup to one restaurant and maps rejection reasons into
 * localized checkout copy.
 */

export interface Promo {
  couponId: number
  /** As the restaurant wrote it, for the receipt. */
  code: string
  discount: Discount
}

/** Why a code was refused. `unknown` is the one that says nothing exists, which is what guessing runs into. */
export type PromoRejection = 'unknown' | 'expired' | 'used_up' | 'below_minimum' | 'customer_limit'

export type PromoAnswer = { ok: true, promo: Promo | null } | { ok: false, reason: string, rejection: PromoRejection }

/** Everything that identifies the buyer, for a code's per-customer limit. */
export interface PromoBuyer {
  customerIds: readonly number[]
  userId: number | null
  /** Where a delivery is going, when it is one. */
  deliveryAddress?: string | null
}

export { normalizePromoCode }

/** Date-only limits describe the restaurant's whole local day. Timed limits keep their exact instant. */
export function evaluateRestaurantPromo(coupon: PromoCodeRecord | undefined, subtotalCents: number | null, now: Date, timeZone: string) {
  if (!coupon)
    return evaluatePromoEligibility(coupon, 0, now)

  const start = coupon.start_date
  const end = coupon.end_date
  const dates = {
    start_date: isCalendarDate(start) ? zonedTimeToUtc(`${start}T00:00`, timeZone).toISOString() : start,
    end_date: isCalendarDate(end) ? new Date(zonedTimeToUtc(`${addDays(end, 1)}T00:00`, timeZone).valueOf() - 1).toISOString() : end,
  }
  // Before a buyer chooses a basket, the minimum is informational.
  return evaluatePromoEligibility({ ...coupon, ...dates }, subtotalCents ?? Number(coupon.min_order_amount ?? 0), now)
}

export async function resolvePromo(
  code: unknown,
  businessId: number,
  subtotalCents: number,
  now: Date,
  timeZone: string,
  buyer?: PromoBuyer,
): Promise<PromoAnswer> {
  const wanted = normalizePromoCode(code)
  if (!wanted)
    return { ok: true, promo: null }

  const coupon = await db.selectFrom('coupons')
    .where('business_id', '=', businessId)
    .where('code', '=', wanted)
    .selectAll()
    .executeTakeFirst() as (PromoCodeRecord & { per_customer_limit?: number | null }) | undefined

  const evaluation = evaluateRestaurantPromo(coupon, subtotalCents, now, timeZone)
  if (!evaluation.ok) {
    if (evaluation.reason === 'expired')
      return { ok: false, rejection: 'expired', reason: t('checkout.promo_expired') }
    if (evaluation.reason === 'used_up')
      return { ok: false, rejection: 'used_up', reason: t('checkout.promo_used_up') }
    if (evaluation.reason === 'below_minimum') {
      return {
        ok: false,
        rejection: 'below_minimum',
        reason: t('checkout.promo_minimum', { amount: ((evaluation.minimumCents ?? 0) / 100).toFixed(2) }),
      }
    }
    return { ok: false, rejection: 'unknown', reason: t('checkout.promo_unknown') }
  }

  const limit = Number(coupon?.per_customer_limit ?? 0)
  if (buyer && limit > 0 && await promoUsesBy(evaluation.couponId, buyer) >= limit)
    return { ok: false, rejection: 'customer_limit', reason: t('checkout.promo_customer_limit') }

  return {
    ok: true,
    promo: {
      couponId: evaluation.couponId,
      code: evaluation.code,
      discount: evaluation.discount,
    },
  }
}

/**
 * How many orders this buyer has used a code on, read across every identity
 * that is the same buyer: their account, the browsers and customer rows linked
 * to it, a card or address they share (`linkedBuyerCustomers`), and the
 * address this order is going to. Uses given back by a cancelled order do not
 * count.
 */
export async function promoUsesBy(couponId: number, buyer: PromoBuyer): Promise<number> {
  const customers = await linkedBuyerCustomers(buyer.customerIds)
  const address = String(buyer.deliveryAddress ?? '').trim().toLowerCase()
  if (!customers.length && !buyer.userId && !address)
    return 0

  const marks = customers.map(() => '?').join(',')
  const [row] = await db.unsafe(`
    SELECT COUNT(*) AS uses FROM promo_redemptions AS redemption
    JOIN orders ON orders.id = redemption.order_id
    WHERE redemption.coupon_id = ? AND redemption.released_at IS NULL
      AND (
        ${customers.length ? `redemption.customer_id IN (${marks}) OR` : ''}
        (? IS NOT NULL AND redemption.user_id = ?)
        OR (? != '' AND lower(trim(orders.delivery_address)) = ?)
      )
  `, [couponId, ...customers, buyer.userId, buyer.userId, address, address]).execute() as Array<{ uses: number }>
  return Number(row?.uses ?? 0)
}

/** Record which buyer used a code on an order, in the order's own transaction. */
export async function recordPromoRedemption(couponId: number, orderId: number, customerId: number | null, userId: number | null): Promise<void> {
  await db.insertInto('promo_redemptions').values({
    uuid: crypto.randomUUID(),
    coupon_id: couponId,
    order_id: orderId,
    customer_id: customerId,
    user_id: userId,
  } as never).execute()
}

/**
 * Give a cancelled order's use of its code back, once: to the buyer's
 * per-customer count and to the code's overall count.
 */
export async function releasePromoRedemption(orderId: number): Promise<void> {
  const released = await db.unsafe(`
    UPDATE promo_redemptions SET released_at = CURRENT_TIMESTAMP
    WHERE order_id = ? AND released_at IS NULL
    RETURNING coupon_id
  `, [orderId]).execute() as Array<{ coupon_id: number }>
  for (const { coupon_id: couponId } of released) {
    await db.unsafe(`
      UPDATE coupons SET usage_count = MAX(COALESCE(usage_count, 0) - 1, 0), updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `, [couponId]).execute()
  }
}

/**
 * Count one use, inside the order's own transaction.
 *
 * The limit is checked again in the same statement that counts, so two orders
 * racing for the last use cannot both have it.
 */
export async function redeemPromo(couponId: number): Promise<boolean> {
  const result = await db.unsafe(`
    UPDATE coupons SET usage_count = COALESCE(usage_count, 0) + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND (usage_limit IS NULL OR usage_limit = 0 OR COALESCE(usage_count, 0) < usage_limit)
    RETURNING id
  `, [couponId]).execute() as unknown[]

  return result.length > 0
}
