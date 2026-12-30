import { executeSql, sql } from '@stacksjs/database/runtime'

export async function customerContactCounts() {
  const [found] = await executeSql<{ total: number, reachable: number }>(sql`
    SELECT COUNT(*) AS total,
      COALESCE(SUM(email != '' AND email NOT LIKE '%@demo.tipami.invalid' AND email NOT LIKE '%.test'), 0) AS reachable
    FROM customers
  `)
  return found
}

export async function rowsWithoutPartner(table: 'business_reviews' | 'orders'): Promise<number> {
  const [found] = await executeSql<{ count: number }>(sql`
    SELECT COUNT(*) AS count FROM ${sql.ref(table)} AS target
    WHERE NOT EXISTS (SELECT 1 FROM businesses b WHERE b.id = target.business_id AND b.is_partner = 1)
  `)
  return Number(found?.count ?? 0)
}
