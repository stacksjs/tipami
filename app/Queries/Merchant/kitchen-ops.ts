import { executeSql, sql } from '@stacksjs/database/runtime'
import { AWAITING_PAYMENT } from './board'
import { kitchenPrepMinutesSql } from '../Order/order-times'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'

export function ordersAwaitingKitchenAlert() {
  return executeSql<{
    id: number
    status: string
    order_type: string | null
    scheduled_for: unknown
    prep_time_minutes: number | null
    busy_prep_bump_minutes: number | null
    has_device: number
  }>(sql`
    SELECT orders.id, orders.status, orders.order_type, orders.scheduled_for, businesses.prep_time_minutes, businesses.busy_prep_bump_minutes,
      EXISTS (
        SELECT 1 FROM push_device_kitchens AS kitchen JOIN push_devices AS device ON device.id = kitchen.push_device_id
        WHERE kitchen.business_id = orders.business_id AND device.active = 1
      ) AS has_device
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
    WHERE orders.status = 'PENDING'
      AND orders.kitchen_notified_at IS NULL
      AND orders.kitchen_acknowledged_at IS NULL
      AND COALESCE((${AWAITING_PAYMENT}), 0) = 0
      AND NOT EXISTS (SELECT 1 FROM csa_boxes WHERE csa_boxes.order_id = orders.id)
    ORDER BY orders.id ASC
  `)
}

export function kitchenAlertDetails(orderId: number) {
  return executeSql<{
    id: number
    business_id: number
    order_type: string | null
    item_count: number | null
    farm_box: number
  }>(sql`
    SELECT orders.id, orders.business_id, orders.order_type,
      (SELECT COALESCE(SUM(quantity), 1) FROM order_items WHERE order_id = orders.id) AS item_count,
      EXISTS (SELECT 1 FROM csa_boxes WHERE csa_boxes.order_id = orders.id) AS farm_box
    FROM orders
    WHERE orders.id = ${orderId} AND orders.status = 'PENDING' AND orders.kitchen_acknowledged_at IS NULL
  `)
}

export function overdueKitchenOrders(cutoff: string) {
  return executeSql<{ id: number }>(sql`
    SELECT orders.id
    FROM orders
    LEFT JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
    WHERE orders.status = 'PENDING'
      AND orders.kitchen_acknowledged_at IS NULL
      AND orders.kitchen_escalated_at IS NULL
      AND orders.order_type IN ('DELIVERY', 'PICKUP')
      AND julianday(orders.created_at) <= julianday(${cutoff})
      AND (orders.scheduled_for IS NULL OR orders.scheduled_for = ''
        OR julianday(orders.scheduled_for) - ${kitchenPrepMinutesSql} / 1440.0 <= julianday(${cutoff}))
      AND NOT (destination.id IS NOT NULL AND destination.stripe_transfer_id IS NULL)
      AND COALESCE((${unconfirmedOrderPayment}), 0) = 0
    ORDER BY orders.id ASC
    LIMIT 25
  `)
}

export function kitchenSalesOrders(businessId: number, since: string) {
  return executeSql<{
    id: number
    customer_id: number | null
    subtotal_cents: number
    discount_amount: number
    total_amount: number
    coupon_id: number | null
    created_at: string
  }>(sql`
    SELECT id, customer_id, subtotal_cents, discount_amount, total_amount, coupon_id, created_at
    FROM orders
    WHERE business_id = ${businessId}
      AND status NOT IN ('CANCELLED', 'REFUNDED')
      AND COALESCE((${unconfirmedOrderPayment}), 0) = 0
      AND julianday(created_at) >= julianday(${since})
  `)
}

export function topKitchenDishes(businessId: number, since: string) {
  return executeSql<{
    product_id: number | null
    name: string
    units_sold: number
    revenue_cents: number
    thumbs_up: number
    thumbs_down: number
  }>(sql`
    SELECT
      oi.product_id,
      COALESCE(p.name, oi.product_name, 'Dish') AS name,
      SUM(oi.quantity) AS units_sold,
      SUM(oi.price * oi.quantity) AS revenue_cents,
      SUM(CASE WHEN oi.rating = 1 THEN 1 ELSE 0 END) AS thumbs_up,
      SUM(CASE WHEN oi.rating = -1 THEN 1 ELSE 0 END) AS thumbs_down
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    LEFT JOIN products p ON p.id = oi.product_id
    WHERE o.business_id = ${businessId}
      AND o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND julianday(o.created_at) >= julianday(${since})
    GROUP BY oi.product_id, COALESCE(p.name, oi.product_name, 'Dish')
    ORDER BY units_sold DESC, thumbs_up DESC
    LIMIT 10
  `)
}

export function topKitchenCoupons(businessId: number, since: string) {
  return executeSql<{
    code: string
    uses: number
    discount_cents: number
    attributed_revenue_cents: number
  }>(sql`
    SELECT
      c.code,
      COUNT(o.id) AS uses,
      SUM(o.discount_amount) AS discount_cents,
      SUM(o.subtotal_cents) AS attributed_revenue_cents
    FROM orders o
    JOIN coupons c ON c.id = o.coupon_id
    WHERE o.business_id = ${businessId}
      AND o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND julianday(o.created_at) >= julianday(${since})
    GROUP BY c.code
    ORDER BY uses DESC
    LIMIT 10
  `)
}
