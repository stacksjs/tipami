import { executeSql, sql } from '@stacksjs/database/runtime'

export interface ReservationCursor {
  date: string
  time: string
  id: number
}

/** `reservationOffer.enabled`, over a joined `businesses` row `b`. */
const takesReservationsSql = sql`(b.is_partner = 1 AND COALESCE(
  CASE WHEN json_valid(b.dining_details_json) THEN json_extract(b.dining_details_json, '$.acceptsReservations') END,
  COALESCE(b.offers_dine_in, 0) = 1 OR COALESCE(b.type, 'restaurant') IN ('restaurant', 'bar')
))`

export function confirmedReservationSlots(customerIds: readonly number[], since: string) {
  return executeSql<{ business_id: number, reserved_date: string, time_slot: string, timezone: string }>(sql`
    SELECT tr.business_id, tr.reserved_date, tr.time_slot, m.timezone
    FROM table_reservations tr
    JOIN businesses b ON b.id = tr.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE tr.customer_id IN (${sql.list(customerIds)}) AND tr.status = 'confirmed' AND tr.reserved_date >= ${since}
  `)
}

export async function buyerReservationRows(customerIds: readonly number[], since: string, before: ReservationCursor | null) {
  const base = sql`
    SELECT tr.*, b.slug AS business_slug, b.name AS business_name, m.timezone AS market_timezone
    FROM table_reservations tr
    JOIN businesses b ON b.id = tr.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE tr.customer_id IN (${sql.list(customerIds)})`
  const active = sql`tr.status IN ('confirmed', 'pending') AND tr.reserved_date >= ${since}`
  const pending = before ? [] : await executeSql(sql`
    ${base} AND ${active}
    ORDER BY tr.reserved_date, tr.time_slot, tr.id
  `)
  const history = await executeSql(sql`
    ${base} AND NOT (${active})
      ${before ? sql`AND (tr.reserved_date, tr.time_slot, tr.id) < (${before.date}, ${before.time}, ${before.id})` : sql``}
    ORDER BY tr.reserved_date DESC, tr.time_slot DESC, tr.id DESC LIMIT 41
  `)
  return { pending, history }
}

export function rankedRestaurants(latitude: number, longitude: number, cuisine: string, limit: number, sort: 'booked' | 'rating' | 'distance') {
  const nearest = sql`(b.latitude - ${latitude}) * (b.latitude - ${latitude})
    + (b.longitude - ${longitude}) * (b.longitude - ${longitude}) * ${Math.cos(latitude * Math.PI / 180) ** 2}`
  const order = {
    booked: sql`booking_count DESC, b.rating_average DESC, b.rating_count DESC, `,
    rating: sql`b.rating_average DESC, b.rating_count DESC, `,
    distance: sql``,
  }[sort]

  return executeSql(sql`
    SELECT
      b.id, b.slug, b.name, b.cuisine, b.type, b.city, b.address,
      b.price_tier, b.rating_average, b.rating_count,
      b.latitude, b.longitude, b.is_partner, b.offers_dine_in, b.dining_details_json,
      m.currency,
      COALESCE(r.booking_count, 0) AS booking_count
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    LEFT JOIN (
      SELECT business_id, COUNT(*) AS booking_count
      FROM table_reservations
      WHERE status != 'cancelled'
      GROUP BY business_id
    ) r ON r.business_id = b.id
    WHERE b.deleted_at IS NULL
      AND ${takesReservationsSql}
      AND (${cuisine} = '' OR instr(lower(COALESCE(b.cuisine, '')), ${cuisine}) > 0)
      AND b.latitude BETWEEN ${latitude - 0.35} AND ${latitude + 0.35}
      AND b.longitude BETWEEN ${longitude - 0.45} AND ${longitude + 0.45}
    ORDER BY ${order}${nearest}, b.id
    LIMIT ${limit}
  `)
}
