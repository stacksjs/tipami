import { executeSql, sql, type Sql } from '@stacksjs/database/runtime'
import type { ActivityQuery } from '../../Actions/Social/activity'
import { regionalBusinessCondition } from './region'

/** Which activity a feed reads: its place filters, whose activity, and the region's places. */
export interface ActivityScope {
  query: ActivityQuery
  followedIds: number[] | null
  /** The region's business ids, or empty when no region narrows the feed. */
  regionPlaces: string
}

function areaCondition({ query, regionPlaces }: ActivityScope) {
  if (regionPlaces)
    return regionalBusinessCondition(regionPlaces)
  if (query.market)
    return sql`b.market_id IN (SELECT id FROM markets WHERE slug = ${query.market})`
}

function placeConditions(scope: ActivityScope): Sql[] {
  const area = areaCondition(scope)
  const where = area ? [area] : []
  if (scope.query.type)
    where.push(sql`b.type = ${scope.query.type}`)
  return where
}

function authorConditions({ query, followedIds }: ActivityScope, column: Sql): Sql[] {
  const where: Sql[] = []
  if (query.authorUserId)
    where.push(sql`${column} = ${query.authorUserId}`)
  if (followedIds)
    where.push(sql`${column} IN (${sql.list(followedIds)})`)
  return where
}

export function reviewActivityRows(scope: ActivityScope, reach: number) {
  const where = [
    sql`br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL`,
    ...placeConditions(scope),
    ...authorConditions(scope, sql`c.user_id`),
  ]
  return executeSql(sql`
    SELECT br.id, br.rating, br.body, br.helpful_count, br.order_id, br.created_at,
      c.name AS author_name, c.user_id AS author_user_id,
      b.slug, b.name AS business_name, b.type, b.cuisine, b.city
    FROM business_reviews br
    JOIN businesses b ON b.id = br.business_id
    LEFT JOIN customers c ON c.id = br.customer_id
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY br.created_at DESC, br.id DESC
    LIMIT ${reach}
  `)
}

/**
 * Public curated lists appear on the unfiltered feed, on profiles, on
 * following feeds, and on market-scoped feeds when at least one place in the
 * list sits in that market.
 */
export function listActivityRows(scope: ActivityScope, reach: number) {
  const where = [sql`cl.is_public = 1`, ...authorConditions(scope, sql`cl.user_id`)]
  const area = areaCondition(scope)
  if (area) {
    where.push(sql`EXISTS (
      SELECT 1 FROM curated_list_items cli
      JOIN businesses b ON b.id = cli.business_id
      WHERE cli.curated_list_id = cl.id AND b.deleted_at IS NULL AND ${area}
    )`)
  }
  return executeSql(sql`
    SELECT cl.id, cl.slug, cl.title, cl.city, cl.created_at, cl.user_id, u.name AS author_name,
      (SELECT COUNT(*) FROM curated_list_items cli WHERE cli.curated_list_id = cl.id) AS item_count
    FROM curated_lists cl
    JOIN users u ON u.id = cl.user_id
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY cl.created_at DESC, cl.id DESC
    LIMIT ${reach}
  `)
}

export function checkinActivityRows(scope: ActivityScope, reach: number) {
  // Where somebody ate says more than a review does, so a closed profile keeps it.
  const where = [
    sql`b.deleted_at IS NULL`,
    sql`NOT EXISTS (SELECT 1 FROM profiles p WHERE p.user_id = pc.user_id AND p.is_public = 0)`,
    ...placeConditions(scope),
    ...authorConditions(scope, sql`pc.user_id`),
  ]
  return executeSql(sql`
    SELECT pc.id, pc.user_id, pc.dish_name, pc.note, pc.created_at, u.name AS author_name,
      b.slug, b.name AS business_name, b.type, b.cuisine, b.city
    FROM place_checkins pc
    JOIN businesses b ON b.id = pc.business_id
    JOIN users u ON u.id = pc.user_id
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY pc.created_at DESC, pc.id DESC
    LIMIT ${reach}
  `)
}
