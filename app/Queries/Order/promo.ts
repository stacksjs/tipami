import { executeSql, sql } from '@stacksjs/database/runtime'

export function buyerPromoUseCount(couponId: number, customerIds: readonly number[], userId: number | null, address: string) {
  return executeSql<{ uses: number }>(sql`
    SELECT COUNT(*) AS uses FROM promo_redemptions AS redemption
    JOIN orders ON orders.id = redemption.order_id
    WHERE redemption.coupon_id = ${couponId} AND redemption.released_at IS NULL
      AND (
        redemption.customer_id IN (${sql.list(customerIds)}) OR
        (${userId} IS NOT NULL AND redemption.user_id = ${userId})
        OR (${address} != '' AND lower(trim(orders.delivery_address)) = ${address})
      )
  `)
}

export function releaseOrderRedemption(orderId: number) {
  return executeSql<{ coupon_id: number }>(sql`
    UPDATE promo_redemptions SET released_at = CURRENT_TIMESTAMP
    WHERE order_id = ${orderId} AND released_at IS NULL
    RETURNING coupon_id
  `)
}

export function decrementPromoUsage(couponId: number) {
  return executeSql(sql`
    UPDATE coupons SET usage_count = MAX(COALESCE(usage_count, 0) - 1, 0), updated_at = CURRENT_TIMESTAMP WHERE id = ${couponId}
  `)
}

export function claimPromoUsage(couponId: number) {
  return executeSql<{ id: number }>(sql`
    UPDATE coupons SET usage_count = COALESCE(usage_count, 0) + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ${couponId} AND (usage_limit IS NULL OR usage_limit = 0 OR COALESCE(usage_count, 0) < usage_limit)
    RETURNING id
  `)
}
