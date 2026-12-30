import { executeSql, sql } from '@stacksjs/database/runtime'

export interface OpenReversal {
  id: number
  kind: 'dispute' | 'refund'
  status: string
  reason: string | null
  reference: string
  orderId: number | null
  tabId: number | null
  businessName: string | null
  amountCents: number
  withdrawnCents: number
  currency: string
  evidenceDueAt: number | null
}

/** Reversals nobody has marked handled. */
export const openReversalRows = sql`
  FROM payment_reversals AS reversal
  LEFT JOIN dine_tab_shares AS share ON share.id = reversal.dine_tab_share_id
  LEFT JOIN tabs ON tabs.id = share.tab_id
  LEFT JOIN orders ON orders.id = reversal.order_id
  LEFT JOIN businesses ON businesses.id = COALESCE(orders.business_id, tabs.business_id)
  WHERE reversal.handled_at IS NULL
`

export function reversalLedgerTotal(reference: string) {
  return executeSql<{ cents: number }>(sql`SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM ledger_entries WHERE external_reference = ${reference}`)
}

export function cancelledOrderPayments(orderId: number) {
  return executeSql<{ reference: string, paid: number, refunded: number, supported: number }>(sql`
    SELECT transaction_id AS reference, amount AS paid, COALESCE(refund_amount, 0) AS refunded, (
      SELECT COALESCE(-SUM(amount_cents), 0) FROM ledger_entries
      WHERE ledger_entries.order_id = payments.order_id AND kind = 'refund' AND external_reference LIKE 'support-refund:%'
    ) AS supported
    FROM payments WHERE order_id = ${orderId} AND payment_provider = 'stripe' AND transaction_id IS NOT NULL
    UNION ALL
    SELECT payment_reference, amount_cents, CASE WHEN json_valid(payload) THEN COALESCE(json_extract(payload, '$.refund.cents'), 0) ELSE 0 END, 0
    FROM order_adjustments WHERE order_id = ${orderId} AND payment_reference <> ''
  `)
}

export function stripePaymentOwner(paymentId: string) {
  return executeSql<{ order_id: number | null, dine_tab_share_id: number | null }>(sql`
    SELECT order_id, NULL AS dine_tab_share_id FROM payments WHERE payment_provider = 'stripe' AND transaction_id = ${paymentId}
    UNION ALL SELECT order_id, NULL FROM order_adjustments WHERE payment_reference = ${paymentId}
    UNION ALL SELECT NULL, id FROM dine_tab_shares WHERE stripe_payment_id = ${paymentId}
    LIMIT 1
  `)
}

export function withdrawnOrderReversal(orderId: number) {
  return executeSql(sql`
    SELECT 1 FROM payment_reversals AS reversal
    LEFT JOIN dine_tab_shares AS share ON share.id = reversal.dine_tab_share_id
    WHERE reversal.withdrawn_cents > 0
      AND (reversal.order_id = ${orderId} OR share.tab_id = (SELECT tab_id FROM orders WHERE id = ${orderId}))
    LIMIT 1
  `)
}

export function openPaymentReversals() {
  return executeSql<OpenReversal>(sql`
    SELECT reversal.id, reversal.kind, reversal.status, reversal.reason, reversal.stripe_reference AS reference,
      reversal.order_id AS orderId, share.tab_id AS tabId, businesses.name AS businessName,
      reversal.amount_cents AS amountCents, reversal.withdrawn_cents AS withdrawnCents, reversal.currency,
      reversal.evidence_due_at AS evidenceDueAt
    ${openReversalRows}
    ORDER BY reversal.evidence_due_at IS NULL, reversal.evidence_due_at, reversal.id
  `)
}
