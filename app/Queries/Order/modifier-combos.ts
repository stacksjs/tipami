import { executeSql, sql } from '@stacksjs/database/runtime'

export function recentModifierChoices(productIds: readonly number[], windowSize: number) {
  return executeSql<{
    item_id: number
    product_id: number
    order_id: number
    customer_id: number | null
    modifier_id: number | null
    quantity: number | null
  }>(sql`
    WITH recent AS (
      SELECT order_items.id, order_items.product_id, orders.id AS order_id, orders.customer_id,
        ROW_NUMBER() OVER (PARTITION BY order_items.product_id ORDER BY order_items.id DESC) AS recency
      FROM order_items
      JOIN orders ON orders.id = order_items.order_id
      WHERE order_items.product_id IN (${sql.list(productIds)})
        AND orders.status NOT IN ('CANCELLED', 'REFUNDED')
        AND EXISTS (
          SELECT 1 FROM order_item_modifiers
          WHERE order_item_modifiers.order_item_id = order_items.id
        )
    )
    SELECT recent.id AS item_id, recent.product_id, recent.order_id, recent.customer_id,
      order_item_modifiers.modifier_id, order_item_modifiers.quantity
    FROM recent
    JOIN order_item_modifiers ON order_item_modifiers.order_item_id = recent.id
    WHERE recent.recency <= ${windowSize}
  `)
}
