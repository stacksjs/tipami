import { executeSql, sql } from '@stacksjs/database/runtime'

export interface PackingShare extends Record<string, unknown> {
  id: number
  customer_id: number
  business_id: number
  market_id: number
  farm_name: string
  market_name: string
  billed_subscription: string | null
  status: 'active' | 'paused' | 'cancelled'
  next_box_at: string | null
  paused_until: string | null
  fulfilment: 'pickup' | 'delivery'
  note: string | null
  delivery_address: string | null
  delivery_latitude: number | null
  delivery_longitude: number | null
  offers_delivery: number
  self_delivery: number
  plan_offers_delivery: number
  offers_pickup: number
  latitude: number | null
  longitude: number | null
  delivery_radius_meters: number | null
  currency: string
  timezone: string
  plan_name: string
  cadence: 'weekly' | 'biweekly' | 'monthly'
  feeds: string | null
  day_of_week: number
  tax_mode: string | null
  default_tax_rate: number | null
}

/**
 * Memberships that may be owed a box. A plan closed to new members
 * (`csa_plans.is_active`) is still packed for the ones it has: they go on
 * paying for it.
 */
const packingShares = sql`
  SELECT s.id, s.customer_id, s.status, s.next_box_at, s.paused_until, s.fulfilment,
    s.note, s.delivery_address, s.delivery_latitude, s.delivery_longitude,
    COALESCE(e.plan_name, p.name) AS plan_name, COALESCE(e.cadence, p.cadence) AS cadence, p.feeds, p.day_of_week,
    p.offers_delivery AS plan_offers_delivery, b.offers_delivery, b.offers_pickup, b.self_delivery,
    b.id AS business_id, b.name AS farm_name, b.latitude, b.longitude, b.delivery_radius_meters,
    m.id AS market_id, m.name AS market_name, COALESCE(e.currency, m.currency) AS currency, m.timezone, m.tax_mode, m.default_tax_rate,
    e.stripe_subscription_id AS billed_subscription
  FROM csa_subscriptions AS s
  JOIN csa_plans AS p ON p.id = s.csa_plan_id
  JOIN businesses AS b ON b.id = p.business_id
  JOIN markets AS m ON m.id = b.market_id
  LEFT JOIN csa_enrollments AS e ON e.csa_subscription_id = s.id AND e.status = 'completed'
  WHERE (s.status IN ('active', 'paused') OR (s.status = 'cancelled' AND e.stripe_subscription_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM csa_invoices i WHERE i.csa_subscription_id = s.id AND i.csa_box_id IS NULL)))
    AND b.is_partner = 1
    AND b.deleted_at IS NULL AND m.is_active = 1
`

export function sharesEligibleForHold(businessId?: number) {
  const filter = businessId === undefined ? sql`` : sql` AND b.id = ${businessId}`
  return executeSql<PackingShare>(sql`${packingShares} AND s.status IN ('active', 'cancelled')${filter}`)
}

export function packingCandidates() {
  return executeSql<PackingShare>(sql`${packingShares} ORDER BY s.id`)
}

export async function packingCandidate(id: number) {
  const [share] = await executeSql<PackingShare>(sql`${packingShares} AND s.id = ${id}`)
  return share
}
