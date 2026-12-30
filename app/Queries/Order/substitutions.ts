import { executeSql, sql } from '@stacksjs/database/runtime'

export function substitutionDetails(orderIds: readonly number[]) {
  return executeSql(sql`
    SELECT sub.*, item.quantity, product.allergens AS replacement_allergens
    FROM order_substitutions AS sub
    LEFT JOIN order_items AS item ON item.id = sub.order_item_id
    LEFT JOIN products AS product ON product.id = sub.replacement_product_id
    WHERE sub.order_id IN (${sql.list(orderIds)})
    ORDER BY sub.id DESC
  `)
}
