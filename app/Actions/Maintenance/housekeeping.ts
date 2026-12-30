import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { cancelAbandonedGroups, cancelWaitingParties, expireDemoPasses, markNoShows, surplusHolds } from '../../Queries/Maintenance/housekeeping'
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
    const waitlistRows = await markNoShows(nowIso, waitlistCutoff)
    const forgotten = await cancelWaitingParties(nowIso, new Date(now.getTime() - WAITLIST_HOURS * 60 * 60 * 1000).toISOString())
    const groupRows = await cancelAbandonedGroups(nowIso, dayCutoff)

    if (groupRows.length > 0) {
      // Cards already handed to a diner must be resolved with Stripe after
      // this transaction commits. Unstarted shares have nothing to return.
      await db.updateTable('group_order_shares')
        .set({ status: 'cancelled', updated_at: nowIso })
        .where('group_order_id', 'in', groupRows.map(row => Number(row.id)))
        .where('status', '=', 'pending').whereNull('stripe_payment_intent_id').execute()
    }

    const passRows = await expireDemoPasses(nowIso)
    return {
      waitlistNoShows: waitlistRows.length,
      expiredWaitlistEntries: forgotten.length,
      expiredGroupOrders: groupRows.length,
      expiredMembershipPasses: passRows.length,
      expiredClaims: await expireUnconfirmedClaims(now),
    }
  }, sqliteWriteOptions())

  const prunedCourierPings = await db.transaction(() => pruneCourierPings(now), sqliteWriteOptions())

  const expiredSurplusReservations = await expireSurplusHolds(now)
  return { ...summary, expiredSurplusReservations, prunedCourierPings }
}

/** Walk a fixed set of IDs in short write transactions, even if a full page is still valid. */
async function expireSurplusHolds(now: Date): Promise<number> {
  const pageSize = 500
  const upper = await db.selectFrom('surplus_reservations').select(['id']).orderBy('id', 'desc').executeTakeFirst()
  const end = Number(upper?.id ?? 0)
  let cursor = 0
  let expired = 0
  while (cursor < end) {
    const batch = await db.transaction(async () => {
      const held = await surplusHolds(cursor, end, pageSize)
      const ids = held.filter(row => holdWindowPassed(row, now)).map(row => Number(row.id))
      if (ids.length) {
        await db.updateTable('surplus_reservations').set({ status: 'expired' })
          .where('status', '=', 'reserved').where('id', 'in', ids).execute()
      }
      return { expired: ids.length, cursor: held.length < pageSize ? end : Number(held.at(-1)!.id) }
    }, sqliteWriteOptions())
    cursor = batch.cursor
    expired += batch.expired
  }
  return expired
}
