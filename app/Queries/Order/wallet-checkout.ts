import { executeSql, sql } from '@stacksjs/database/runtime'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'

export function expiredPendingOrder(orderId: number, now: number) {
  return executeSql<{ id: number, uuid: string }>(sql`
    SELECT orders.id, orders.uuid
    FROM orders
    WHERE orders.id = ${orderId} AND orders.status = 'PENDING'
      AND orders.checkout_wallet_expires_at <= ${now}
      AND (${unconfirmedOrderPayment})
  `)
}

export function overdueWalletOrders(cutoff: number) {
  return executeSql<{ id: number }>(sql`
    SELECT orders.id FROM orders
    WHERE orders.status = 'PENDING' AND orders.checkout_wallet_expires_at <= ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM payments WHERE payments.order_id = orders.id AND payments.payment_provider = 'stripe' AND payments.status = 'processing'
      )
      AND (${unconfirmedOrderPayment})
    ORDER BY RANDOM() LIMIT 20
  `)
}
