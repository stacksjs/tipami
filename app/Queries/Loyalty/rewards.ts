import { executeSql, sql } from '@stacksjs/database/runtime'
import { settledOrderPayment } from '../Order/settled-payment'

export function firstDeliveredPurchase(customerIds: readonly number[]) {
  return executeSql<{ id: number, customer_id: number, currency: string | null, subtotal_cents: number, businessName: string | null }>(sql`
    SELECT orders.id, orders.customer_id, orders.currency, orders.subtotal_cents, businesses.name AS businessName
    FROM orders LEFT JOIN businesses ON businesses.id = orders.business_id
    WHERE orders.customer_id IN (${sql.list(customerIds)}) AND orders.status = 'DELIVERED' AND ${settledOrderPayment}
    ORDER BY orders.id ASC LIMIT 1
  `)
}
