import type { Sql } from '@stacksjs/database/runtime'
import { executeSql, sql } from '@stacksjs/database/runtime'

const ORDER_DETAILS = [
  'contact_phone', 'delivery_address', 'delivery_latitude', 'delivery_longitude', 'dropoff_pin_latitude', 'dropoff_pin_longitude',
  'delivery_instructions', 'special_instructions', 'gift_recipient', 'gift_message',
]

interface RetentionRule {
  set: Sql
  where: Sql
}

export function retentionRules(cutoff: string, statuses: readonly string[]): Record<string, RetentionRule> {
  const FINISHED_ORDERS = sql`
    SELECT o.id FROM orders o
    WHERE o.status NOT IN (${sql.list(statuses)})
      AND julianday(COALESCE(NULLIF(o.delivered_at, ''), NULLIF(o.scheduled_for, ''), o.created_at)) < julianday(${cutoff})
      AND NOT EXISTS (SELECT 1 FROM order_issues i WHERE i.order_id = o.id AND i.resolved_at IS NULL)
      -- A disputed payment is defended with where the order went.
      AND NOT EXISTS (SELECT 1 FROM payment_reversals r WHERE r.order_id = o.id AND r.handled_at IS NULL)
  `

  /** Shared baskets that became such an order. */
  const FINISHED_GROUPS = sql`SELECT group_order_id FROM orders WHERE group_order_id IS NOT NULL AND id IN (${FINISHED_ORDERS})`

  /**
   * Personal details that nobody needs once the thing they were for is over.
   * Only finished rows: a booking that has passed, a claim that was decided, an
   * order that arrived. Amounts, items and statuses stay, so reports and the
   * books do not change.
   */
  return {
    waitlist_entries: {
      set: sql`guest_name = '', contact_phone = ''`,
      where: sql`status NOT IN ('waiting', 'notified') AND julianday(created_at) < julianday(${cutoff}) AND (guest_name != '' OR contact_phone != '')`,
    },
    table_reservations: {
      set: sql`guest_name = '', guest_phone = '', notes = ''`,
      where: sql`julianday(reserved_date) < julianday(${cutoff}) AND (guest_name != '' OR guest_phone != '' OR notes != '')`,
    },
    claims: {
      set: sql`claimant_name = '', claimant_email = '', message = NULL`,
      where: sql`status != 'pending' AND julianday(COALESCE(decided_at, created_at)) < julianday(${cutoff}) AND (claimant_name != '' OR claimant_email != '' OR message IS NOT NULL)`,
    },
    partner_inquiries: {
      set: sql`contact_name = '', contact_email = '', notes = ''`,
      where: sql`status IN ('approved', 'declined') AND julianday(created_at) < julianday(${cutoff}) AND (contact_name != '' OR contact_email != '' OR notes != '')`,
    },
    delivery_stops: {
      set: sql`address = '', latitude = NULL, longitude = NULL, recipient_name = NULL, recipient_phone = NULL, notes = NULL`,
      where: sql`order_id IN (${FINISHED_ORDERS}) AND (address != '' OR COALESCE(latitude, recipient_name, recipient_phone, notes) IS NOT NULL)`,
    },
    // Where it went is the most personal thing an order holds. A promo code's
    // once-per-address check forgets with it; the buyer's account and card do not.
    orders: {
      set: sql.join(ORDER_DETAILS.map(column => sql`${sql.ref(column)} = NULL`)),
      where: sql`id IN (${FINISHED_ORDERS}) AND COALESCE(${sql.join(ORDER_DETAILS.map(column => sql`${sql.ref(column)}`))}) IS NOT NULL`,
    },
    order_messages: { set: sql`body = ''`, where: sql`order_id IN (${FINISHED_ORDERS}) AND body != ''` },
    kitchen_messages: { set: sql`body = ''`, where: sql`order_id IN (${FINISHED_ORDERS}) AND body != ''` },
    order_issues: { set: sql`description = ''`, where: sql`order_id IN (${FINISHED_ORDERS}) AND description != ''` },
    // The receipt a repeated checkout is answered with names the address too.
    order_idempotency: { set: sql`receipt = NULL`, where: sql`order_id IN (${FINISHED_ORDERS}) AND receipt IS NOT NULL` },
    // Only the address goes: what the change cost and gave back is bookkeeping.
    order_adjustments: {
      set: sql`payload = json_remove(payload, '$.change.address')`,
      where: sql`order_id IN (${FINISHED_ORDERS}) AND json_valid(payload) AND json_type(payload, '$.change.address') IS NOT NULL`,
    },
    group_checkouts: { set: sql`checkout = '{}'`, where: sql`group_order_id IN (${FINISHED_GROUPS}) AND checkout != '{}'` },
    group_order_shares: { set: sql`member_name = ''`, where: sql`group_order_id IN (${FINISHED_GROUPS}) AND member_name != ''` },
  }
}

export function clearBatch(table: string, { set, where }: RetentionRule, limit: number) {
  const target = sql.ref(table)
  return executeSql<{ id: number }>(sql`
    UPDATE ${target} SET ${set} WHERE id IN (SELECT id FROM ${target} WHERE ${where} LIMIT ${limit}) RETURNING id
  `)
}
