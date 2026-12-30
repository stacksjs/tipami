import { executeSql, sql } from '@stacksjs/database/runtime'

export function dineShareRefundCounts(tabId: number) {
  return executeSql<{ paid: number, refunded: number | null }>(sql`
    SELECT COUNT(*) AS paid, SUM(CASE WHEN refunds.state = 'refunded' AND shares.closed_outside IS NULL THEN 1 ELSE 0 END) AS refunded
    FROM dine_tab_shares AS shares
    LEFT JOIN dine_share_refunds AS refunds ON refunds.dine_tab_share_id = shares.id
    WHERE shares.tab_id = ${tabId} AND (shares.paid_at IS NOT NULL OR shares.closed_outside = 'paid_directly')
  `)
}
