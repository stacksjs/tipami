import { executeSql, sql } from '@stacksjs/database/runtime'

export function creditedSubstitutions(orderId: number) {
  return executeSql<{ order_item_id: number, status: string, delta_cents: number, credit_cents: number, tax_credit_cents: number, quantity: number }>(sql`
    SELECT sub.order_item_id, sub.status, sub.delta_cents, sub.credit_cents, sub.tax_credit_cents, item.quantity
    FROM order_substitutions AS sub JOIN order_items AS item ON item.id = sub.order_item_id
    WHERE sub.order_id = ${orderId} AND sub.status IN ('accepted', 'removed') AND sub.credit_cents > 0
  `)
}
