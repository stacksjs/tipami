import { executeSql, sql } from '@stacksjs/database/runtime'
import { originalOrderCashCents } from './adjustment-charges'

export type CancellationOrder = { id: number, uuid: string, order_id: number, order_uuid: string, currency: string, total_amount: number }

export function cancelledOrderCharge(cancellationUuid: string, intentId: string) {
  return executeSql<{
    id: number, order_id: number, order_uuid: string, currency: string, total_amount: number,
    payment_state: string, updated_at: string | null, payment_id: number | null, amount: number, payment_currency: string,
    change_id: number | null, change_uuid: string | null,
  }>(sql`
    WITH cancelled_order AS (
      SELECT cancellation.id, cancellation.order_id, cancellation.payment_state, cancellation.updated_at,
        orders.uuid AS order_uuid, orders.currency, ${originalOrderCashCents} AS total_amount
      FROM delivery_cancellations AS cancellation
      JOIN orders ON orders.id = cancellation.order_id
      WHERE cancellation.uuid = ${cancellationUuid} AND cancellation.payment_state IN ('pending', 'refunded', 'review')
        AND orders.status IN ('CANCELLED', 'REFUNDED')
    )
    SELECT cancelled_order.*, payment.id AS payment_id, payment.amount, payment.currency AS payment_currency,
      NULL AS change_id, NULL AS change_uuid
    FROM cancelled_order
    JOIN payments AS payment ON payment.order_id = cancelled_order.order_id
      AND payment.transaction_id = ${intentId} AND payment.payment_provider = 'stripe'
    UNION ALL
    SELECT cancelled_order.*, NULL AS payment_id, change.amount_cents AS amount, cancelled_order.currency AS payment_currency,
      change.id AS change_id, change.uuid AS change_uuid
    FROM cancelled_order
    JOIN order_adjustments AS change ON change.order_id = cancelled_order.order_id
      AND change.payment_reference = ${intentId} AND change.status IN ('applied', 'paid')
  `)
}

export function cancelledChargeUnderReview(cancellationUuid: string, intentId: string) {
  return executeSql<{
    id: number, order_id: number, currency: string, amount: number,
  }>(sql`
    WITH cancelled_order AS (
      SELECT cancellation.id, cancellation.order_id, orders.currency
      FROM delivery_cancellations AS cancellation
      JOIN orders ON orders.id = cancellation.order_id
      WHERE cancellation.uuid = ${cancellationUuid} AND cancellation.payment_state = 'review'
        AND orders.status IN ('CANCELLED', 'REFUNDED')
    )
    SELECT cancelled_order.id, cancelled_order.order_id, cancelled_order.currency, payment.amount
    FROM cancelled_order
    JOIN payments AS payment ON payment.order_id = cancelled_order.order_id
      AND payment.transaction_id = ${intentId} AND payment.payment_provider = 'stripe'
    UNION ALL
    SELECT cancelled_order.id, cancelled_order.order_id, cancelled_order.currency, change.amount_cents AS amount
    FROM cancelled_order
    JOIN order_adjustments AS change ON change.order_id = cancelled_order.order_id
      AND change.payment_reference = ${intentId} AND change.status IN ('applied', 'paid')
    LIMIT 1
  `)
}

export function cancelledOrderByState(cancellationId: number, state: 'pending' | 'review') {
  return executeSql<CancellationOrder>(sql`
    SELECT cancellation.id, cancellation.uuid, orders.id AS order_id, orders.uuid AS order_uuid,
      orders.currency, ${originalOrderCashCents} AS total_amount
    FROM delivery_cancellations AS cancellation
    JOIN orders ON orders.id = cancellation.order_id
    WHERE cancellation.id = ${cancellationId} AND cancellation.payment_state = ${state} AND orders.status IN ('CANCELLED', 'REFUNDED')
  `)
}
