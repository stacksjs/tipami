import { executeSql, sql } from '@stacksjs/database/runtime'

export function directoryCityRows() {
  return executeSql(sql`
    SELECT
      b.city AS city,
      COUNT(*) AS total,
      AVG(b.latitude) AS avg_lat,
      AVG(b.longitude) AS avg_lng,
      COALESCE(m.currency, 'usd') AS currency,
      COALESCE(m.country_code, CASE WHEN LOWER(COALESCE(m.currency, 'usd')) = 'eur' THEN 'DE' ELSE 'US' END) AS country_code,
      COALESCE(m.slug, '') AS market_slug
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.deleted_at IS NULL
      AND b.city IS NOT NULL
      AND TRIM(b.city) != ''
    GROUP BY b.city, m.country_code, m.currency, m.slug
    ORDER BY total DESC
    LIMIT 120
  `)
}
