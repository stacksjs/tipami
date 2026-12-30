import { executeSql, sql, type Sql } from '@stacksjs/database/runtime'
import type { SurplusReservationView } from '../../Actions/Business/surplus'
import { publicSurplusWhere } from './surplus-schedule'

const reservationSelect = sql`
  SELECT sr.id, sr.uuid, sr.surplus_bag_id, sr.customer_id, sr.quantity, sr.total_cents, sr.pickup_code, sr.status, sr.redeemed_at, sr.created_at, m.timezone,
    sb.title, sb.quantity_remaining, b.slug AS business_slug, b.name AS business_name, details.collected_at, details.pickup_date,
    COALESCE(details.pickup_start, sb.pickup_start) AS pickup_start,
    COALESCE(details.pickup_end, sb.pickup_end) AS pickup_end,
    COALESCE(details.currency, m.currency, 'usd') AS currency
  FROM surplus_reservations sr
  JOIN surplus_bags sb ON sb.id = sr.surplus_bag_id
  JOIN businesses b ON b.id = sb.business_id
  LEFT JOIN markets m ON m.id = b.market_id
  LEFT JOIN surplus_reservation_details details ON details.reservation_id = sr.id
`

export function buyerReservations(customerIds: number[]) {
  return executeSql(sql`
    ${reservationSelect}
    WHERE sr.customer_id IN (${sql.list(customerIds)}) AND sr.status IN ('reserved', 'collected', 'picked_up')
    ORDER BY sr.id DESC
  `)
}

export function pickupReservations(businessSlug: string, code: string, reservationId?: number) {
  return executeSql(sql`
    ${reservationSelect}
    WHERE b.slug = ${businessSlug} AND b.deleted_at IS NULL AND sr.pickup_code = ${code}
      AND sr.status IN ('reserved', 'collected', 'picked_up')
      ${reservationId == null ? sql`` : sql`AND sr.id = ${reservationId}`}
    LIMIT 2
  `)
}

export function previousReservation(uuid: string) {
  return executeSql(sql`${reservationSelect} WHERE sr.uuid = ${uuid} LIMIT 1`)
}

export function businessReservationRows(slug: string, limit: number) {
  return executeSql(sql`
    ${reservationSelect}
    WHERE b.slug = ${slug} AND b.deleted_at IS NULL
    ORDER BY sr.id DESC LIMIT ${limit}
  `)
}

export function recordCollection(reservation: SurplusReservationView, collectedAt: string, staffId: number) {
  return executeSql(sql`
    INSERT INTO surplus_reservation_details
      (reservation_id, currency, pickup_start, pickup_end, pickup_date, collected_at, collected_by_user_id)
    VALUES (${reservation.id}, ${reservation.currency}, ${reservation.pickupStart}, ${reservation.pickupEnd}, ${reservation.pickupDate}, ${collectedAt}, ${staffId})
    ON CONFLICT (reservation_id) DO UPDATE SET
      collected_at = excluded.collected_at,
      collected_by_user_id = excluded.collected_by_user_id
  `)
}

const publicSurplusFrom = sql`
  FROM surplus_bags sb
  JOIN businesses b ON b.id = sb.business_id
  LEFT JOIN markets m ON m.id = b.market_id
`

export function reservableBags(businessIds: number[]) {
  return executeSql(sql`
    SELECT sb.business_id, sb.pickup_end, sb.is_active, sb.is_recurring, sb.recurring_days, sb.published_on,
      sb.created_at, sb.updated_at, b.features_json, m.timezone
    ${publicSurplusFrom}
    WHERE ${publicSurplusWhere} AND sb.quantity_remaining > 0 AND sb.business_id IN (${sql.list(businessIds)})
  `)
}

export function publicBags(options: { market?: string, businessSlug?: string, includeSoldOut?: boolean }, limit: number, offset: number) {
  const where: Sql[] = [publicSurplusWhere]
  if (!options.includeSoldOut)
    where.push(sql`sb.quantity_remaining > 0`)
  if (options.businessSlug)
    where.push(sql`b.slug = ${options.businessSlug}`)
  if (options.market)
    where.push(sql`m.slug = ${options.market}`)
  return executeSql(sql`
    SELECT sb.*, b.slug AS business_slug, b.name AS business_name, b.city, b.cuisine,
      b.type AS business_type, b.features_json, m.timezone, COALESCE(m.currency, 'usd') AS currency
    ${publicSurplusFrom}
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY sb.quantity_remaining DESC, sb.id DESC
    LIMIT ${limit} OFFSET ${offset}
  `)
}

export function surplusBusiness(businessSlug: string) {
  return executeSql(sql`
    SELECT b.id, b.slug, b.name, b.city, b.cuisine, b.type, b.features_json, m.timezone, COALESCE(m.currency, 'usd') AS currency
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.slug = ${businessSlug} AND b.deleted_at IS NULL
    LIMIT 1
  `)
}

export function activeBagForReservation(bagId: number) {
  return executeSql(sql`
    SELECT
      sb.*,
      b.slug AS business_slug,
      b.name AS business_name,
      b.is_partner,
      b.features_json,
      m.timezone,
      COALESCE(m.orders_paused, 0) AS orders_paused,
      COALESCE(m.currency, 'usd') AS currency
    ${publicSurplusFrom}
    WHERE sb.id = ${bagId} AND sb.is_active = 1 AND b.deleted_at IS NULL
    LIMIT 1
  `)
}

export function reservedHolds(customerIds: number[]) {
  return executeSql(sql`
    SELECT sr.id, sr.created_at, details.pickup_date, COALESCE(details.pickup_end, sb.pickup_end) AS pickup_end, m.timezone
    FROM surplus_reservations sr
    JOIN surplus_bags sb ON sb.id = sr.surplus_bag_id
    JOIN businesses b ON b.id = sb.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    LEFT JOIN surplus_reservation_details details ON details.reservation_id = sr.id
    WHERE sr.customer_id IN (${sql.list(customerIds)}) AND sr.status = 'reserved'
  `)
}
