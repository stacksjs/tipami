import { executeSql, sql } from '@stacksjs/database/runtime'

export type WalletEntry = {
  id: number
  customerId: number
  businessId: number | null
  amountCents: number
  isExpiring: number
  expiresAt: number | null
  createdAt: number | null
  availableNow: number
  allocatedCents: number
}

export function walletEntries(customerIds: readonly number[], currency: string) {
  return executeSql<WalletEntry>(sql`
    SELECT credit.id, credit.customer_id AS customerId, credit.business_id AS businessId,
      credit.amount_cents AS amountCents, credit.expires_at IS NOT NULL AS isExpiring,
      julianday(credit.expires_at) AS expiresAt, julianday(credit.created_at) AS createdAt,
      credit.expires_at IS NULL OR julianday(credit.expires_at) > julianday('now') AS availableNow,
      COALESCE((SELECT SUM(allocation.amount_cents - COALESCE((
          SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
          WHERE restoration.order_wallet_allocation_id = allocation.id
        ), 0)) FROM order_wallet_allocations AS allocation
        WHERE allocation.store_credit_id = credit.id AND allocation.released_at IS NULL), 0) AS allocatedCents
    FROM store_credits AS credit
    WHERE credit.customer_id IN (${sql.list(customerIds)}) AND LOWER(credit.currency) = ${currency}
    ORDER BY credit.id
  `)
}

export function capturedWalletRemainders(orderId: number) {
  return executeSql<{ id: number, remaining: number }>(sql`
    SELECT allocation.id, allocation.amount_cents - COALESCE(SUM(restoration.amount_cents), 0) AS remaining
    FROM order_wallet_allocations AS allocation
    LEFT JOIN order_wallet_restorations AS restoration ON restoration.order_wallet_allocation_id = allocation.id
    WHERE allocation.order_id = ${orderId} AND allocation.captured_at IS NOT NULL AND allocation.released_at IS NULL
    GROUP BY allocation.id ORDER BY allocation.id
  `)
}
