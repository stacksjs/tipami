import type { Sql } from '@stacksjs/database/runtime'
import { executeSql, sql } from '@stacksjs/database/runtime'

export type IdKind = 'claim' | 'business' | 'courier' | 'order' | 'stop' | 'cancellation' | 'issue' | 'group' | 'review' | 'flag' | 'dineRefund' | 'reversal' | 'route'

/** For each kind owned by a business: `id` and the `business` it reaches. */
const BUSINESS_OF: Record<Exclude<IdKind, 'claim' | 'courier'>, Sql> = {
  business: sql`SELECT id, id AS business FROM businesses WHERE id IN`,
  order: sql`SELECT id, business_id AS business FROM orders WHERE id IN`,
  stop: sql`SELECT stop.id, orders.business_id AS business FROM delivery_stops AS stop LEFT JOIN orders ON orders.id = stop.order_id WHERE stop.id IN`,
  cancellation: sql`SELECT cancellation.id, orders.business_id AS business FROM delivery_cancellations AS cancellation LEFT JOIN orders ON orders.id = cancellation.order_id WHERE cancellation.id IN`,
  issue: sql`SELECT issue.id, orders.business_id AS business FROM order_issues AS issue LEFT JOIN orders ON orders.id = issue.order_id WHERE issue.id IN`,
  group: sql`SELECT id, business_id AS business FROM group_orders WHERE id IN`,
  review: sql`SELECT id, business_id AS business FROM business_reviews WHERE id IN`,
  flag: sql`SELECT flag.id, review.business_id AS business FROM review_flags AS flag LEFT JOIN business_reviews AS review ON review.id = flag.business_review_id WHERE flag.id IN`,
  dineRefund: sql`SELECT refund.id, tabs.business_id AS business FROM dine_share_refunds AS refund
    LEFT JOIN dine_tab_shares AS share ON share.id = refund.dine_tab_share_id
    LEFT JOIN tabs ON tabs.id = share.tab_id WHERE refund.id IN`,
  reversal: sql`SELECT reversal.id, COALESCE(orders.business_id, tabs.business_id) AS business FROM payment_reversals AS reversal
    LEFT JOIN orders ON orders.id = reversal.order_id
    LEFT JOIN dine_tab_shares AS share ON share.id = reversal.dine_tab_share_id
    LEFT JOIN tabs ON tabs.id = share.tab_id WHERE reversal.id IN`,
  // A route is the demo's only if every order on it is; one with no stops is nobody's.
  route: sql`SELECT route.id, orders.business_id AS business FROM delivery_routes AS route
    LEFT JOIN delivery_stops AS stop ON stop.delivery_route_id = route.id
    LEFT JOIN orders ON orders.id = stop.order_id WHERE route.id IN`,
}

export const BATCH = 500

async function rowsFor<T>(query: Sql, ids: number[]): Promise<T[]> {
  const rows: T[] = []
  for (let index = 0; index < ids.length; index += BATCH) {
    const batch = ids.slice(index, index + BATCH)
    rows.push(...await executeSql<T>(sql`${query} (${sql.list(batch)})`))
  }
  return rows
}

export function businessSlugs(ids: number[]) {
  return rowsFor<{ id: number, slug: string }>(sql`SELECT id, slug FROM businesses WHERE id IN`, ids)
}

export function courierEmails(ids: number[]) {
  return rowsFor<{ id: number, email: string | null }>(sql`
    SELECT couriers.id, users.email FROM couriers
    LEFT JOIN users ON users.id = couriers.user_id WHERE couriers.id IN
  `, ids)
}

export function claimEmails(ids: number[]) {
  return rowsFor<{ id: number, claimant_email: string }>(sql`SELECT id, claimant_email FROM claims WHERE id IN`, ids)
}

export function owningBusinesses(kind: keyof typeof BUSINESS_OF, ids: number[]) {
  return rowsFor<{ id: number, business: number | null }>(BUSINESS_OF[kind], ids)
}
