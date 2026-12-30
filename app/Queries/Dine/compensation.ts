import { executeSql, sql } from '@stacksjs/database/runtime'

/** Credit given for problems with a tab's rounds, by the buyer who holds it. Referral and other credit does not count. */
export function roundCreditsByBuyer(tabId: number) {
  return executeSql<{ customerId: number, cents: number }>(sql`
    SELECT credit.customer_id AS customerId, SUM(credit.amount_cents) AS cents
    FROM store_credits AS credit JOIN orders ON orders.id = credit.order_id
    WHERE orders.tab_id = ${tabId} AND orders.status = 'DELIVERED' AND credit.amount_cents > 0
      AND (credit.reason LIKE '%issue credit%' OR credit.reason LIKE '%item substitution credit%')
    GROUP BY credit.customer_id
  `)
}

export function tabRefundTotals(tabId: number, shareId: number) {
  return executeSql<{ paid: number | null, refunded: number | null }>(sql`
    SELECT SUM(shares.amount_cents) AS paid, SUM(CASE WHEN refund.id IS NOT NULL AND shares.id <> ${shareId} THEN shares.amount_cents ELSE 0 END) AS refunded
    FROM dine_tab_shares AS shares
    LEFT JOIN dine_share_refunds AS refund ON refund.dine_tab_share_id = shares.id AND COALESCE(refund.review_reason, '') NOT IN ('failed', 'credited')
    WHERE shares.tab_id = ${tabId} AND shares.paid_at IS NOT NULL
  `)
}

export function shareRefundAllocations(orderId: number) {
  return executeSql<{ allocation: string | null, amount_cents: number }>(sql`
    SELECT refund.allocation, refund.amount_cents FROM dine_share_refunds AS refund
    JOIN dine_tab_shares AS share ON share.id = refund.dine_tab_share_id
    JOIN orders ON orders.tab_id = share.tab_id
    WHERE orders.id = ${orderId} AND COALESCE(refund.review_reason, '') NOT IN ('failed', 'credited')
  `)
}
