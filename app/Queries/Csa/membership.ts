import { executeSql, sql } from '@stacksjs/database/runtime'

export function farmPlanRows(limit: number, market?: string) {
  const marketClause = market ? sql`AND m.slug = ${market}` : sql``
  return executeSql(sql`
    SELECT
      cp.id, cp.name AS plan_name, cp.description, cp.price_cents, cp.cadence,
      cp.feeds, cp.day_of_week, cp.offers_delivery AS plan_delivery,
      b.slug AS farm_slug, b.name AS farm_name, b.city, b.cuisine, b.type,
      b.offers_pickup, b.offers_delivery AS farm_delivery,
      m.slug AS market_slug, m.currency
    FROM csa_plans cp
    JOIN businesses b ON b.id = cp.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE cp.is_active = 1
      AND b.deleted_at IS NULL
      ${marketClause}
    ORDER BY cp.price_cents ASC, cp.id ASC
    LIMIT ${limit}
  `)
}

export interface MembershipFarm extends Record<string, unknown> {
  slug: string
  market: string
  timezone: string
  currency: string
}

export async function membershipFarm(businessId: number): Promise<MembershipFarm | undefined> {
  const [farm] = await executeSql<MembershipFarm>(sql`
    SELECT b.*, m.slug AS market, m.timezone, m.currency, m.orders_paused FROM businesses AS b
    JOIN markets AS m ON m.id = b.market_id WHERE b.id = ${businessId} AND b.is_partner = 1
      AND b.deleted_at IS NULL AND m.is_active = 1
  `)
  return farm
}

export async function latestPackedBox(subscription: number, customer: number) {
  const [box] = await executeSql<{ packingDate: string, trackingToken: string }>(sql`
    SELECT b.packing_date AS packingDate, o.tracking_token AS trackingToken
    FROM csa_boxes AS b JOIN orders AS o ON o.id = b.order_id
    WHERE b.csa_subscription_id = ${subscription} AND o.customer_id = ${customer}
    ORDER BY b.packing_date DESC LIMIT 1
  `)
  return box
}

export async function boxesBeingPacked(businessId: number) {
  const [row] = await executeSql<{ count: number }>(sql`
    SELECT COUNT(*) AS count FROM csa_boxes AS box JOIN orders ON orders.id = box.order_id
    WHERE orders.business_id = ${businessId} AND orders.status IN ('PENDING', 'PROCESSING')
  `)
  return Number(row?.count ?? 0)
}
