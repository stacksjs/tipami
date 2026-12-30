import { executeSql, sql } from '@stacksjs/database/runtime'

// Use the same clock for the business and the menu.
export function reorderAvailableSql(now: string) {
  return sql`
    b.is_partner = 1 AND b.deleted_at IS NULL AND COALESCE(m.orders_paused, 0) = 0
    AND (b.orders_paused_until IS NULL OR b.orders_paused_until = '' OR julianday(b.orders_paused_until) <= julianday(${now}))
  `
}

export function reorderBusiness(businessId: number, now: string) {
  return executeSql(sql`
    SELECT b.id, b.slug, b.name, m.timezone, m.currency
    FROM businesses b LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.id = ${businessId} AND ${reorderAvailableSql(now)}
  `)
}

export function recentReorderItems(customerIds: readonly number[], now: string, take: number) {
  return executeSql(sql`
    WITH latest AS (
      SELECT MAX(o.id) AS order_id
      FROM orders o
      JOIN businesses b ON b.id = o.business_id
      LEFT JOIN markets m ON m.id = b.market_id
      WHERE o.customer_id IN (${sql.list(customerIds)})
        AND o.status = 'DELIVERED'
        AND o.order_type IN ('DELIVERY', 'PICKUP')
        AND ${reorderAvailableSql(now)}
        AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM csa_boxes cb WHERE cb.order_id = o.id)
      GROUP BY o.business_id
      ORDER BY order_id DESC
      LIMIT ${take}
    ), preview AS (
      SELECT i.order_id, i.product_name, i.quantity,
        ROW_NUMBER() OVER (PARTITION BY i.order_id ORDER BY i.id) AS position
      FROM order_items i JOIN latest ON latest.order_id = i.order_id
    )
    SELECT o.id, o.total_amount, o.currency, o.created_at, b.slug, b.name, preview.quantity, preview.product_name
    FROM preview
    JOIN orders o ON o.id = preview.order_id
    JOIN businesses b ON b.id = o.business_id
    WHERE preview.position <= 3
    ORDER BY o.id DESC, preview.position
  `)
}
