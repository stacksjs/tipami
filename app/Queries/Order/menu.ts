import { executeSql, sql } from '@stacksjs/database/runtime'

export function popularMenuProducts(businessId: number, limit: number) {
  return executeSql<{ id: number }>(sql`
    SELECT order_items.product_id AS id, SUM(order_items.quantity) AS sold
    FROM order_items
    JOIN orders ON orders.id = order_items.order_id
    WHERE orders.business_id = ${businessId} AND orders.status NOT IN ('CANCELLED', 'REFUNDED') AND order_items.product_id IS NOT NULL
    GROUP BY order_items.product_id
    HAVING SUM(order_items.quantity) >= 2
    ORDER BY sold DESC, order_items.product_id
    LIMIT ${limit}
  `)
}
