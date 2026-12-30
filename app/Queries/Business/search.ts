import { executeSql, sql, type Sql } from '@stacksjs/database/runtime'
import type { BoundingBox } from '@stacksjs/commerce/geo'
import type { PromoCodeRecord } from '@stacksjs/commerce/promo'
import type { BusinessSearchQuery } from '../../Actions/Business/search'

/** The columns that decide whether a place is in a page and where it ranks. */
const DISCOVERY_COLUMNS = [
  'id', 'name', 'slug', 'type', 'cuisine', 'city', 'latitude', 'longitude', 'price_tier',
  'rating_average', 'rating_count', 'is_partner', 'is_claimed', 'offers_delivery', 'offers_pickup',
  'offers_dine_in', 'prep_time_minutes', 'busy_prep_bump_minutes', 'orders_paused_until', 'market_id',
  'accepts_waitlist',
]
const FULFILMENT_COLUMNS = { delivery: 'offers_delivery', pickup: 'offers_pickup', dinein: 'offers_dine_in' } as const

export function discoveryCandidates(
  query: BusinessSearchQuery,
  box: Omit<BoundingBox, 'crossesAntimeridian'> | null,
  slugs: string[] | undefined,
  withDescription: boolean,
  ordering: { now: Date, pausedMarkets: number[] } | null,
) {
  const where: Sql[] = [sql`deleted_at IS NULL`]
  if (box) {
    where.push(sql`latitude BETWEEN ${box.minLatitude} AND ${box.maxLatitude}`)
    where.push(sql`longitude BETWEEN ${box.minLongitude} AND ${box.maxLongitude}`)
  }
  if (slugs)
    where.push(sql`slug IN (${sql.list(slugs)})`)
  if (query.type)
    where.push(sql`type = ${query.type}`)
  if (ordering) {
    where.push(sql`is_partner = 1`)
    // A paused kitchen or market cannot take the order this filter promises.
    where.push(sql`COALESCE(julianday(orders_paused_until) > julianday(${ordering.now.toISOString()}), 0) = 0`)
    if (ordering.pausedMarkets.length)
      where.push(sql`(market_id IS NULL OR market_id NOT IN (${sql.list(ordering.pausedMarkets)}))`)
  }
  if (query.fulfilment)
    where.push(sql`${sql.ref(FULFILMENT_COLUMNS[query.fulfilment])} = 1`)
  if (query.service)
    where.push(sql`${sql.ref(FULFILMENT_COLUMNS[query.service])} = 1`)
  if (typeof query.maxPriceTier === 'number' && Number.isFinite(query.maxPriceTier)) {
    // A place with no tier recorded reads as the middle one, as its card does.
    where.push(sql`COALESCE(NULLIF(price_tier, 0), 2) <= ${Math.max(1, Math.min(4, Math.round(query.maxPriceTier)))}`)
  }
  if (typeof query.minRating === 'number' && Number.isFinite(query.minRating) && query.minRating > 0)
    where.push(sql`rating_average >= ${query.minRating}`)

  const columns = withDescription ? [...DISCOVERY_COLUMNS, 'description'] : DISCOVERY_COLUMNS
  return executeSql(sql`
    SELECT ${sql.join(columns.map(column => sql`${sql.ref(column)}`))}
    FROM businesses WHERE ${sql.join(where, sql` AND `)}
  `)
}

export function activeCouponRows(businessIds: number[]) {
  return executeSql<PromoCodeRecord & { business_id: number, market_timezone: string | null }>(sql`
    SELECT c.*, m.timezone AS market_timezone
    FROM coupons c
    JOIN businesses b ON b.id = c.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE c.business_id IN (${sql.list(businessIds)}) AND c.is_active = 1
  `)
}

export function dishStatsRows(businessId: number) {
  return executeSql(sql`
    SELECT
      oi.product_id,
      SUM(oi.quantity) AS order_count,
      SUM(CASE WHEN oi.rating = 1 THEN 1 ELSE 0 END) AS thumbs_up,
      SUM(CASE WHEN oi.rating = -1 THEN 1 ELSE 0 END) AS thumbs_down
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE o.business_id = ${businessId}
      AND o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND oi.product_id IS NOT NULL
    GROUP BY oi.product_id
  `)
}
