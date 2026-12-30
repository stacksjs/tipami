import { executeSql, sql } from '@stacksjs/database/runtime'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'

/** The order is not the kitchen's yet: its money has not arrived. Needs `order_connect_payments` joined as `destination`. */
export const AWAITING_PAYMENT = sql`orders.status = 'PENDING' AND (
  (destination.id IS NOT NULL AND destination.stripe_transfer_id IS NULL)
  OR (${unconfirmedOrderPayment})
)`

export function visibleKitchenOrders(businessId: number, statuses: readonly string[]) {
  return executeSql(sql`
    WITH active AS (
      SELECT id FROM orders WHERE business_id = ${businessId} AND status IN (${sql.list(statuses)})
    ), history AS (
      SELECT id FROM orders WHERE business_id = ${businessId} AND (status IS NULL OR status NOT IN (${sql.list(statuses)}))
      ORDER BY julianday(created_at) DESC, id DESC LIMIT 20
    ), visible AS (
      SELECT id FROM active UNION ALL SELECT id FROM history
    )
    SELECT orders.*, tabs.status AS tab_status, tabs.paid_cents AS tab_paid, cancellation.payment_state AS cancellation_payment,
      ${AWAITING_PAYMENT} AS awaiting_payment,
      destination.id IS NOT NULL AND COALESCE(orders.checkout_wallet_cents, 0) = 0 AND EXISTS (
        SELECT 1 FROM payments p WHERE p.order_id = orders.id AND p.payment_provider = 'stripe'
          AND p.provider_captured_at IS NOT NULL
          AND (p.status = 'processing' OR (p.status = 'succeeded' AND destination.transfer_state IS NOT NULL))
      ) AS captured_card_payment,
      box.plan_name AS csa_plan_name, box.feeds AS csa_feeds, box.packing_date AS csa_packing_date
    FROM visible JOIN orders ON orders.id = visible.id
    LEFT JOIN tabs ON tabs.id = orders.tab_id
    LEFT JOIN delivery_cancellations AS cancellation ON cancellation.order_id = orders.id
    LEFT JOIN csa_boxes AS box ON box.order_id = orders.id
    LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
    ORDER BY julianday(orders.created_at), orders.id
  `)
}

export function recentKitchenSales(businessId: number, since: string, until: string) {
  return executeSql<{
    status: string
    total_amount: number | null
    service_fee_cents: number | null
    placed_at: string
    merchant_net: number | null
    awaiting_payment: number | null
  }>(sql`
    SELECT orders.status, orders.total_amount, orders.service_fee_cents, ${AWAITING_PAYMENT} AS awaiting_payment,
      strftime('%Y-%m-%dT%H:%M:%SZ', orders.created_at) AS placed_at,
      (SELECT SUM(amount_cents) FROM ledger_entries
        WHERE order_id = orders.id AND party_type = 'business' AND party_id = orders.business_id
          AND (kind IN ('order_revenue', 'tax_withheld')
            OR (orders.merchant_delivery = 1 AND kind IN ('delivery_fee', 'tip')))) AS merchant_net
    FROM orders LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
    WHERE orders.business_id = ${businessId}
      AND julianday(orders.created_at) >= julianday(${since}) AND julianday(orders.created_at) <= julianday(${until})
  `)
}

export function kitchenOrderForUpdate(orderId: number) {
  return executeSql<{
    status: string
    order_type: string
    business_id: number
    customer_id: number | null
    subtotal_cents: number | null
    merchant_delivery: number
    tab_id: number | null
    tab_status: string | null
    tab_paid: number | null
    scheduled_for: unknown
    prep_time_minutes: number | null
    busy_prep_bump_minutes: number | null
    csa_box_id: number | null
    awaiting_payment: number | null
  }>(sql`
    SELECT orders.status, orders.order_type, orders.tab_id, orders.scheduled_for,
      orders.business_id, orders.customer_id, orders.subtotal_cents,
      COALESCE(orders.merchant_delivery, businesses.self_delivery) AS merchant_delivery,
      tabs.status AS tab_status, tabs.paid_cents AS tab_paid, businesses.prep_time_minutes, businesses.busy_prep_bump_minutes,
      csa_boxes.id AS csa_box_id, ${AWAITING_PAYMENT} AS awaiting_payment
    FROM orders
    LEFT JOIN tabs ON tabs.id = orders.tab_id
    LEFT JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN csa_boxes ON csa_boxes.order_id = orders.id
    LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
    WHERE orders.id = ${orderId}
  `)
}
