import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { holdWindowPassed } from '../Business/surplus-schedule'
import { expireUnconfirmedClaims } from '../Claim/claims'
import { pruneCourierPings } from '../Courier/pings'

/** Longer than anyone stands in line. A party still waiting then is one the restaurant never cleared. */
const WAITLIST_HOURS = 6

export interface HousekeepingSummary {
  waitlistNoShows: number
  expiredWaitlistEntries: number
  expiredGroupOrders: number
  expiredSurplusReservations: number
  expiredMembershipPasses: number
  expiredClaims: number
  prunedCourierPings: number
}

/**
 * Periodic marketplace housekeeping:
 * 1. Mark walk-in waitlist parties notified >10 minutes ago without seating as `no_show`,
 *    and take off parties nobody called within `WAITLIST_HOURS`.
 * 2. Cancel abandoned open and locked group orders after a day or at the scheduled preparation cutoff.
 * 3. Expire uncollected surplus bag reservations whose pickup window is over.
 * 4. Mark demo passes whose `current_period_end` has elapsed as `expired`. A subscription ends when Stripe says so (`syncOverduePasses`).
 * 5. Close listing claims whose confirmation mail was never answered.
 * 6. Delete courier position fixes older than the retention period
 *    (`courierPingRetentionDays`), in its own transaction so a large backlog
 *    does not hold the write lock the rest of the sweep needs.
 */
export async function runMarketplaceHousekeeping(now = new Date()): Promise<HousekeepingSummary> {
  const nowIso = now.toISOString()
  const waitlistCutoff = new Date(now.getTime() - 10 * 60 * 1000).toISOString()
  const dayCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()

  const summary = await db.transaction(async () => {
    const waitlistRows = await db.unsafe(`
      SELECT id FROM waitlist_entries
      WHERE status = 'notified'
        AND notified_at IS NOT NULL
        AND julianday(notified_at) <= julianday(?)
      LIMIT 100
    `, [waitlistCutoff]).execute() as Array<{ id: number }>

    if (waitlistRows.length > 0) {
      const placeholders = waitlistRows.map(() => '?').join(', ')
      await db.unsafe(
        `UPDATE waitlist_entries SET status = 'no_show', updated_at = ? WHERE id IN (${placeholders})`,
        [nowIso, ...waitlistRows.map(r => Number(r.id))],
      ).execute()
    }

    const forgotten = await db.unsafe(`
      UPDATE waitlist_entries SET status = 'cancelled', updated_at = ?
      WHERE status = 'waiting' AND julianday(created_at) <= julianday(?)
      RETURNING id
    `, [nowIso, new Date(now.getTime() - WAITLIST_HOURS * 60 * 60 * 1000).toISOString()]).execute() as Array<{ id: number }>

    const groupRows = await db.unsafe(`
      SELECT id FROM group_orders
      WHERE status IN ('open', 'locked')
        AND (julianday(created_at) < julianday(?) OR (payment_mode = 'split' AND EXISTS (
          SELECT 1 FROM group_checkouts c WHERE c.group_order_id = group_orders.id
            AND julianday(json_extract(c.checkout, '$.placeBy')) < julianday(?)
        )))
        AND NOT EXISTS (SELECT 1 FROM orders WHERE orders.group_order_id = group_orders.id)
      LIMIT 100
    `, [dayCutoff, nowIso]).execute() as Array<{ id: number }>

    if (groupRows.length > 0) {
      const placeholders = groupRows.map(() => '?').join(', ')
      await db.unsafe(
        `UPDATE group_orders SET status = 'cancelled', updated_at = ? WHERE id IN (${placeholders})`,
        [nowIso, ...groupRows.map(r => Number(r.id))],
      ).execute()
      // Cards already handed to a diner must be resolved with Stripe after
      // this transaction commits. Unstarted shares have nothing to return.
      await db.unsafe(
        `UPDATE group_order_shares SET status = 'cancelled', updated_at = ?
         WHERE group_order_id IN (${placeholders}) AND status = 'pending' AND stripe_payment_intent_id IS NULL`,
        [nowIso, ...groupRows.map(r => Number(r.id))],
      ).execute()
    }

    // A hold whose pickup window is over (in its market's time) keeps nothing:
    // it expires, and stops counting against the buyer's limit on holds.
    const heldRows = await db.unsafe(`
      SELECT sr.id, sr.created_at, details.pickup_date, COALESCE(details.pickup_end, sb.pickup_end) AS pickup_end, m.timezone
      FROM surplus_reservations sr
      JOIN surplus_bags sb ON sb.id = sr.surplus_bag_id
      JOIN businesses b ON b.id = sb.business_id
      LEFT JOIN markets m ON m.id = b.market_id
      LEFT JOIN surplus_reservation_details details ON details.reservation_id = sr.id
      WHERE sr.status = 'reserved'
      ORDER BY sr.id ASC
      LIMIT 500
    `).execute() as unknown as Array<Record<string, unknown>>
    const surplusRows = heldRows.filter(row => holdWindowPassed(row, now)).map(row => ({ id: Number(row.id) }))

    if (surplusRows.length > 0) {
      const placeholders = surplusRows.map(() => '?').join(', ')
      await db.unsafe(
        `UPDATE surplus_reservations SET status = 'expired' WHERE id IN (${placeholders})`,
        surplusRows.map(r => Number(r.id)),
      ).execute()
    }

    const passRows = await db.unsafe(`
      SELECT id FROM membership_passes
      WHERE status = 'active'
        AND stripe_subscription_id IS NULL
        AND current_period_end IS NOT NULL
        AND current_period_end != ''
        AND julianday(current_period_end) < julianday(?)
      LIMIT 100
    `, [nowIso]).execute() as Array<{ id: number }>

    if (passRows.length > 0) {
      const placeholders = passRows.map(() => '?').join(', ')
      await db.unsafe(
        `UPDATE membership_passes SET status = 'expired', updated_at = ? WHERE id IN (${placeholders})`,
        [nowIso, ...passRows.map(r => Number(r.id))],
      ).execute()
    }

    return {
      waitlistNoShows: waitlistRows.length,
      expiredWaitlistEntries: forgotten.length,
      expiredGroupOrders: groupRows.length,
      expiredSurplusReservations: surplusRows.length,
      expiredMembershipPasses: passRows.length,
      expiredClaims: await expireUnconfirmedClaims(now),
    }
  }, sqliteWriteOptions())

  const prunedCourierPings = await db.transaction(() => pruneCourierPings(now), sqliteWriteOptions())

  return { ...summary, prunedCourierPings }
}
