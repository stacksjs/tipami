import { executeSql, sql } from '@stacksjs/database/runtime'
import type { BoundingBox } from '@stacksjs/commerce/geo'

// Use one bind parameter regardless of the number of places in the region.
export function regionalBusinessCondition(ids: string) {
  return sql`b.id IN (SELECT value FROM json_each(${ids}))`
}

export function placesInBox(market: string, box: BoundingBox) {
  return executeSql<{ id: number, latitude: number, longitude: number }>(sql`
    SELECT b.id, b.latitude, b.longitude
    FROM businesses b JOIN markets m ON m.id = b.market_id
    WHERE m.slug = ${market} AND b.deleted_at IS NULL
      AND b.latitude BETWEEN ${box.minLatitude} AND ${box.maxLatitude} AND b.longitude BETWEEN ${box.minLongitude} AND ${box.maxLongitude}
  `)
}
