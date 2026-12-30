import { executeSql, sql } from '@stacksjs/database/runtime'
import type { PaymentReviewReason } from '../../Actions/Payment/provider-error'

export type CancellationPaymentState = 'none' | 'pending' | 'refunded' | 'review'

export type CancellationSource = 'delivery' | 'kitchen' | 'checkout'

type CancellationPaymentRow<State extends CancellationPaymentState> = {
  id: number
  orderId: number
  businessName: string | null
  source: CancellationSource
  paymentState: State
  totalCents: number
  currency: string
  /** Why the refund is in review, and the provider's words for it; null outside review. */
  reviewReason: PaymentReviewReason | null
  reviewDetail: string | null
}

const cancelledOrderRows = sql`
  FROM delivery_cancellations AS cancellation
  JOIN orders ON orders.id = cancellation.order_id
  LEFT JOIN businesses ON businesses.id = orders.business_id
  WHERE orders.status IN ('CANCELLED', 'REFUNDED')
`

export const openCancellationPaymentRows = sql`${cancelledOrderRows} AND cancellation.payment_state IN ('pending', 'review')`

const cancellationPaymentFields = sql`
  SELECT cancellation.id, orders.id AS orderId, businesses.name AS businessName,
    cancellation.source, cancellation.payment_state AS paymentState,
    cancellation.review_reason AS reviewReason, cancellation.review_detail AS reviewDetail,
    orders.total_amount AS totalCents, lower(orders.currency) AS currency
`

export function returnedCancellationTenders(orderId: number, cancellationId: number) {
  return executeSql<{ wallet_restored: number, card_refunded: number }>(sql`
    SELECT EXISTS(
      SELECT 1 FROM order_wallet_allocations
      WHERE order_id = ${orderId} AND captured_at IS NOT NULL AND released_at IS NOT NULL
    ) AS wallet_restored,
    EXISTS(
      SELECT 1 FROM payments
      WHERE order_id = ${orderId} AND payment_provider = 'stripe' AND status = 'refunded' AND refund_amount > 0
      UNION ALL
      SELECT 1 FROM order_adjustments
      WHERE order_id = ${orderId} AND payment_reference IS NOT NULL AND status IN ('applied', 'paid')
        AND CASE WHEN json_valid(payload) THEN
          json_extract(payload, '$.refund.cents') > 0
          AND json_extract(payload, '$.refund.cancellation') = ${cancellationId}
          AND COALESCE(json_extract(payload, '$.refund.needsReview'), 0) = 0
        END
    ) AS card_refunded
  `)
}

export function originalSupportDebits(orderId: number) {
  return executeSql<{ id: number, party_type: 'business' | 'courier' | 'platform' | 'tax', party_id: number, amount_cents: number, currency: string }>(sql`
    SELECT id, party_type, party_id, amount_cents, currency FROM ledger_entries
    WHERE order_id = ${orderId} AND kind = 'refund'
      AND (external_reference LIKE 'support-refund:%' OR external_reference LIKE 'support-credit:%')
  `)
}

export function cancellationPayments() {
  return executeSql<CancellationPaymentRow<'pending' | 'review'>>(sql`${cancellationPaymentFields} ${openCancellationPaymentRows}
    ORDER BY CASE cancellation.payment_state WHEN 'review' THEN 0 ELSE 1 END, cancellation.id
  `)
}

export function orderCancellationPayments(orderId: number) {
  return executeSql<CancellationPaymentRow<CancellationPaymentState>>(sql`${cancellationPaymentFields} ${cancelledOrderRows}
    AND orders.id = ${orderId}
  `)
}
