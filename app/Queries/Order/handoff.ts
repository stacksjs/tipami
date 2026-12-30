import { executeSql, sql } from '@stacksjs/database/runtime'

export function courierRatingTotals(courierId: number) {
  return executeSql<{ total: number, liked: number | null }>(sql`
    SELECT COUNT(*) AS total, SUM(CASE WHEN thumbs = 'up' THEN 1 ELSE 0 END) AS liked
    FROM courier_ratings WHERE courier_id = ${courierId}
  `)
}
