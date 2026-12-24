import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { log } from '@stacksjs/logging'
import { KITCHEN_ACTIVE_STATUSES } from '../Order/merchant-delivery'

/** Anything shorter would take details away while a refund or a complaint can still be open. */
export const SHORTEST_RETENTION_DAYS = 30
/** Rows per rule and run. A backlog is worked off over several nights. */
const BATCH = 2000

const active = KITCHEN_ACTIVE_STATUSES.map(status => `'${status}'`).join(', ')
const FINISHED_ORDERS = `
  SELECT o.id FROM orders o
  WHERE o.status NOT IN (${active})
    AND julianday(COALESCE(NULLIF(o.delivered_at, ''), NULLIF(o.scheduled_for, ''), o.created_at)) < julianday(?1)
    AND NOT EXISTS (SELECT 1 FROM order_issues i WHERE i.order_id = o.id AND i.resolved_at IS NULL)
    -- A disputed payment is defended with where the order went.
    AND NOT EXISTS (SELECT 1 FROM payment_reversals r WHERE r.order_id = o.id AND r.handled_at IS NULL)
`

/** Shared baskets that became such an order. */
const FINISHED_GROUPS = `SELECT group_order_id FROM orders WHERE group_order_id IS NOT NULL AND id IN (${FINISHED_ORDERS})`

const ORDER_DETAILS = [
  'contact_phone', 'delivery_address', 'delivery_latitude', 'delivery_longitude', 'dropoff_pin_latitude', 'dropoff_pin_longitude',
  'delivery_instructions', 'special_instructions', 'gift_recipient', 'gift_message',
]

/**
 * Personal details that nobody needs once the thing they were for is over.
 * Only finished rows: a booking that has passed, a claim that was decided, an
 * order that arrived. Amounts, items and statuses stay, so reports and the
 * books do not change. `?1` is the cutoff.
 */
const RULES: Record<string, { set: string, where: string }> = {
  waitlist_entries: {
    set: `guest_name = '', contact_phone = ''`,
    where: `status NOT IN ('waiting', 'notified') AND julianday(created_at) < julianday(?1) AND (guest_name != '' OR contact_phone != '')`,
  },
  table_reservations: {
    set: `guest_name = '', guest_phone = '', notes = ''`,
    where: `julianday(reserved_date) < julianday(?1) AND (guest_name != '' OR guest_phone != '' OR notes != '')`,
  },
  claims: {
    set: `claimant_name = '', claimant_email = '', message = NULL`,
    where: `status != 'pending' AND julianday(COALESCE(decided_at, created_at)) < julianday(?1) AND (claimant_name != '' OR claimant_email != '' OR message IS NOT NULL)`,
  },
  partner_inquiries: {
    set: `contact_name = '', contact_email = '', notes = ''`,
    where: `status IN ('approved', 'declined') AND julianday(created_at) < julianday(?1) AND (contact_name != '' OR contact_email != '' OR notes != '')`,
  },
  delivery_stops: {
    set: `address = '', latitude = NULL, longitude = NULL, recipient_name = NULL, recipient_phone = NULL, notes = NULL`,
    where: `order_id IN (${FINISHED_ORDERS}) AND (address != '' OR COALESCE(latitude, recipient_name, recipient_phone, notes) IS NOT NULL)`,
  },
  // Where it went is the most personal thing an order holds. A promo code's
  // once-per-address check forgets with it; the buyer's account and card do not.
  orders: {
    set: ORDER_DETAILS.map(column => `${column} = NULL`).join(', '),
    where: `id IN (${FINISHED_ORDERS}) AND COALESCE(${ORDER_DETAILS.join(', ')}) IS NOT NULL`,
  },
  order_messages: { set: `body = ''`, where: `order_id IN (${FINISHED_ORDERS}) AND body != ''` },
  kitchen_messages: { set: `body = ''`, where: `order_id IN (${FINISHED_ORDERS}) AND body != ''` },
  order_issues: { set: `description = ''`, where: `order_id IN (${FINISHED_ORDERS}) AND description != ''` },
  // The receipt a repeated checkout is answered with names the address too.
  order_idempotency: { set: `receipt = NULL`, where: `order_id IN (${FINISHED_ORDERS}) AND receipt IS NOT NULL` },
  // Only the address goes: what the change cost and gave back is bookkeeping.
  order_adjustments: {
    set: `payload = json_remove(payload, '$.change.address')`,
    where: `order_id IN (${FINISHED_ORDERS}) AND json_valid(payload) AND json_type(payload, '$.change.address') IS NOT NULL`,
  },
  group_checkouts: { set: `checkout = '{}'`, where: `group_order_id IN (${FINISHED_GROUPS}) AND checkout != '{}'` },
  group_order_shares: { set: `member_name = ''`, where: `group_order_id IN (${FINISHED_GROUPS}) AND member_name != ''` },
}

/** The configured period, or null while it is off or too short to be safe. */
export function personalDataRetentionDays(configured: unknown = env.TIPAMI_PERSONAL_DATA_RETENTION_DAYS): number | null {
  const days = Number(configured || 0)
  if (!days)
    return null
  if (!Number.isInteger(days) || days < SHORTEST_RETENTION_DAYS) {
    log.warn(`TIPAMI_PERSONAL_DATA_RETENTION_DAYS must be a whole number of at least ${SHORTEST_RETENTION_DAYS}. Nothing is cleared.`, { configured })
    return null
  }
  return days
}

/** Clear personal details older than `days`. How many rows of each table changed; empty while off. */
export async function clearOldPersonalData(days = personalDataRetentionDays(), now = new Date()): Promise<Record<string, number>> {
  if (!days)
    return {}
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString()
  const cleared: Record<string, number> = {}
  for (const [table, { set, where }] of Object.entries(RULES)) {
    // One transaction each, so a backlog never holds the write lock for long.
    const rows = await db.transaction(() => db.unsafe(
      `UPDATE ${table} SET ${set} WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ${BATCH}) RETURNING id`,
      [cutoff],
    ).execute(), sqliteWriteOptions()) as unknown as unknown[]
    if (rows.length > 0)
      cleared[table] = rows.length
  }
  return cleared
}
