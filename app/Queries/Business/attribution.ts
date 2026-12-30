import { executeSql, sql } from '@stacksjs/database/runtime'

export function listingSourceCounts() {
  return executeSql(sql`
    SELECT COALESCE(source, 'curated') AS source, COUNT(*) AS count
    FROM businesses
    WHERE deleted_at IS NULL
    GROUP BY COALESCE(source, 'curated')
  `)
}

export function photoCreditCounts(limit: number) {
  return executeSql(sql`
    SELECT TRIM(bp.credit) AS credit, COUNT(*) AS count
    FROM business_photos bp
    INNER JOIN businesses b ON b.id = bp.business_id
    WHERE b.deleted_at IS NULL AND TRIM(COALESCE(bp.credit, '')) <> ''
    GROUP BY TRIM(bp.credit)
    ORDER BY COUNT(*) DESC, TRIM(bp.credit) ASC
    LIMIT ${limit}
  `)
}
