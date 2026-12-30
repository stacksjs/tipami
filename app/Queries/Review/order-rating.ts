import { executeSql, sql } from '@stacksjs/database/runtime'

export function businessForOrder(orderId: number) {
  return executeSql(sql`
    SELECT businesses.id, businesses.name, businesses.slug, businesses.type,
      businesses.cuisine, businesses.is_partner, markets.timezone
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    WHERE orders.id = ${orderId}
  `)
}
