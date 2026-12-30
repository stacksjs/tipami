import { executeSql, sql } from '@stacksjs/database/runtime'

/** Count all three kinds of activity in one database round trip. */
export async function activityCounts(customerIds: readonly number[]) {
  const ids = sql.list(customerIds)
  const [counts] = await executeSql<{ orders: number, reviews: number, shares: number }>(sql`
    SELECT
      (SELECT COUNT(*) FROM orders WHERE customer_id IN (${ids})) AS orders,
      (SELECT COUNT(*) FROM business_reviews WHERE customer_id IN (${ids})) AS reviews,
      (SELECT COUNT(*) FROM csa_subscriptions WHERE customer_id IN (${ids})) AS shares
  `)
  return counts
}

export function ensureSupportRole(role: string, guard: string, stamp: string) {
  return executeSql(sql`
    INSERT OR IGNORE INTO roles(name, guard_name, created_at, updated_at)
    VALUES (${role}, ${guard}, ${stamp}, ${stamp})
  `)
}
