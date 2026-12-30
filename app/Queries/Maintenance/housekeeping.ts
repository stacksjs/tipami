import { executeSql, sql } from '@stacksjs/database/runtime'

export function markNoShows(now: string, cutoff: string) {
  return executeSql<{ id: number }>(sql`
    UPDATE waitlist_entries SET status = 'no_show', updated_at = ${now}
    WHERE id IN (
      SELECT id FROM waitlist_entries
      WHERE status = 'notified' AND notified_at IS NOT NULL AND julianday(notified_at) <= julianday(${cutoff})
      ORDER BY id LIMIT 100
    ) RETURNING id
  `)
}

export function cancelWaitingParties(now: string, cutoff: string) {
  return executeSql<{ id: number }>(sql`
    UPDATE waitlist_entries SET status = 'cancelled', updated_at = ${now}
    WHERE status = 'waiting' AND julianday(created_at) <= julianday(${cutoff})
    RETURNING id
  `)
}

export function cancelAbandonedGroups(now: string, cutoff: string) {
  return executeSql<{ id: number }>(sql`
    UPDATE group_orders SET status = 'cancelled', updated_at = ${now}
    WHERE id IN (
      SELECT id FROM group_orders
      WHERE status IN ('open', 'locked')
        AND (julianday(created_at) < julianday(${cutoff}) OR (payment_mode = 'split' AND EXISTS (
          SELECT 1 FROM group_checkouts c WHERE c.group_order_id = group_orders.id
            AND julianday(json_extract(c.checkout, '$.placeBy')) < julianday(${now})
        )))
        AND NOT EXISTS (SELECT 1 FROM orders WHERE orders.group_order_id = group_orders.id)
      ORDER BY id LIMIT 100
    ) RETURNING id
  `)
}

export function expireDemoPasses(now: string) {
  return executeSql<{ id: number }>(sql`
    UPDATE membership_passes SET status = 'expired', updated_at = ${now}
    WHERE id IN (
      SELECT id FROM membership_passes
      WHERE status = 'active' AND stripe_subscription_id IS NULL
        AND current_period_end IS NOT NULL AND current_period_end != ''
        AND julianday(current_period_end) < julianday(${now})
      ORDER BY id LIMIT 100
    ) RETURNING id
  `)
}

export function surplusHolds(cursor: number, end: number, limit: number) {
  return executeSql(sql`
    SELECT sr.id, sr.created_at, details.pickup_date, COALESCE(details.pickup_end, sb.pickup_end) AS pickup_end, m.timezone
    FROM surplus_reservations sr
    JOIN surplus_bags sb ON sb.id = sr.surplus_bag_id
    JOIN businesses b ON b.id = sb.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    LEFT JOIN surplus_reservation_details details ON details.reservation_id = sr.id
    WHERE sr.status = 'reserved' AND sr.id > ${cursor} AND sr.id <= ${end}
    ORDER BY sr.id LIMIT ${limit}
  `)
}
