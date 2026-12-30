import { executeSql, sql } from '@stacksjs/database/runtime'

export function supportConnectRefundTotal(orderId: number) {
  return executeSql<{ cents: number }>(sql`
    SELECT COALESCE(SUM(amount_cents), 0) AS cents
    FROM ledger_entries
    WHERE order_id = ${orderId} AND kind = 'payout' AND party_type = 'business'
      AND external_reference LIKE 'support-connect-refund:%'
  `)
}
