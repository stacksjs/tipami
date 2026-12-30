import { executeSql, sql } from '@stacksjs/database/runtime'

interface CapturedDestinationPayment {
  orderId: number
  businessName: string
  amountCents: number
  currency: 'usd' | 'eur'
}

// Legacy destination allocations have both tender columns unset.
const capturedDestinationPayments = sql`
  FROM payments p
  JOIN orders o ON o.id = p.order_id
  JOIN businesses b ON b.id = o.business_id
  JOIN order_connect_payments destination ON destination.order_id = o.id
  WHERE p.payment_provider = 'stripe' AND p.provider_captured_at IS NOT NULL
    AND p.transaction_id IS NOT NULL AND o.status IN ('PENDING', 'PROCESSING', 'SHIPPED')
    AND COALESCE(o.checkout_wallet_cents, 0) = 0
    AND NOT EXISTS (SELECT 1 FROM group_orders g WHERE g.id = o.group_order_id AND g.payment_mode = 'split')
    AND ((destination.wallet_credit_cents = 0 AND destination.cash_cents = destination.total_cents)
      OR (destination.wallet_credit_cents IS NULL AND destination.cash_cents IS NULL))
`

export const pendingDestinationRows = sql`${capturedDestinationPayments} AND p.status = 'processing'`

export function pendingDestinationSettlements() {
  return executeSql<CapturedDestinationPayment>(sql`
    SELECT o.id AS orderId, b.name AS businessName, p.amount AS amountCents, destination.currency AS currency
    ${pendingDestinationRows}
    ORDER BY p.provider_captured_at, o.id
  `)
}

export function orderDestinationPayment(orderId: number) {
  return executeSql<{ orderUuid: string, planUuid: string, intentId: string, status: string }>(sql`
    SELECT o.uuid AS orderUuid, destination.uuid AS planUuid, p.transaction_id AS intentId, p.status AS status
    ${capturedDestinationPayments} AND o.id = ${orderId} AND p.status IN ('processing', 'succeeded', 'completed')
  `)
}
