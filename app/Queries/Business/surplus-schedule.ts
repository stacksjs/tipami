import { executeSql, sql } from '@stacksjs/database/runtime'

/** Shared SQL aliases for the market, business and bag on every public surface. */
export const publicSurplusWhere = sql`sb.is_active = 1 AND b.deleted_at IS NULL AND b.is_partner = 1 AND COALESCE(m.orders_paused, 0) = 0`

export function scheduledBags() {
  return executeSql(sql`
    SELECT sb.id, sb.business_id, sb.pickup_end, sb.is_active, sb.is_recurring, sb.recurring_days,
      sb.published_on, sb.created_at, sb.updated_at, b.features_json, m.timezone
    FROM surplus_bags sb
    JOIN businesses b ON b.id = sb.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.deleted_at IS NULL AND (sb.is_active = 1 OR sb.is_recurring = 1)
  `)
}

export function republishBag(id: number, date: string, updatedAt: string) {
  return executeSql(sql`
    UPDATE surplus_bags
    SET is_active = 1, quantity_remaining = quantity_total, published_on = ${date}, updated_at = ${updatedAt}
    WHERE id = ${id}
  `)
}

export function savedBagRows(userId: number) {
  return executeSql(sql`
    SELECT DISTINCT sb.id, sb.title, sb.pickup_end, sb.is_active, sb.is_recurring, sb.recurring_days,
      sb.published_on, sb.created_at, sb.updated_at, b.slug, b.name, b.features_json, m.timezone
    FROM customers c
    JOIN favorites f ON f.customer_id = c.id
    JOIN businesses b ON b.id = f.business_id
    JOIN surplus_bags sb ON sb.business_id = b.id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE c.user_id = ${userId} AND ${publicSurplusWhere} AND sb.quantity_remaining > 0
  `)
}
