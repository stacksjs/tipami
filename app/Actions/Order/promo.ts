import type { PromoCodeRecord } from '@stacksjs/commerce/promo'
import { buyerPromoUseCount, claimPromoUsage, decrementPromoUsage, releaseOrderRedemption } from '../../Queries/Order/promo'
import type { Discount } from './pricing'
import { evaluatePromoEligibility, normalizePromoCode } from '@stacksjs/commerce/promo'
import { db } from '@stacksjs/database'
import { formatMoney } from '../../Shared/money'
import { currentLocale, t } from '../Locale/translate'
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

export type PromoAnswer = { ok: true, promo: Promo | null } | { ok: false, reason: string, rejection: PromoRejection, minimumCents?: number, currency?: string }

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
  // The minimum is informational while browsing without a basket.
  return evaluatePromoEligibility(coupon, subtotalCents ?? Number(coupon?.min_order_amount ?? 0), now, timeZone)
}

export async function resolvePromo(
  code: unknown,
  businessId: number,
  subtotalCents: number,
  now: Date,
  timeZone: string,
  buyer?: PromoBuyer,
  currency = 'usd',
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
        minimumCents: evaluation.minimumCents,
        currency,
        reason: t('checkout.promo_minimum', { amount: formatMoney(evaluation.minimumCents, currency, currentLocale()) }),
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
async function promoUsesBy(couponId: number, buyer: PromoBuyer): Promise<number> {
  const customers = await linkedBuyerCustomers(buyer.customerIds)
  const address = String(buyer.deliveryAddress ?? '').trim().toLowerCase()
  if (!customers.length && !buyer.userId && !address)
    return 0
  const [row] = await buyerPromoUseCount(couponId, customers, buyer.userId, address)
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
  const released = await releaseOrderRedemption(orderId)
  for (const { coupon_id: couponId } of released) {
    await decrementPromoUsage(couponId)
  }
}

/**
 * Count one use, inside the order's own transaction.
 *
 * The limit is checked again in the same statement that counts, so two orders
 * racing for the last use cannot both have it.
 */
export async function redeemPromo(couponId: number): Promise<boolean> {
  const result = await claimPromoUsage(couponId)

  return result.length > 0
}
