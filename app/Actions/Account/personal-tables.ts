import { eraseRows, exportRows, personalTables, reviewedBusinesses } from '../../Queries/Account/personal-tables'
import { recomputeRating } from '../Review/write'

export { personalFiles } from '../../Queries/Account/personal-tables'

/**
 * Tables with a column that looks personal and is not: they hold ids of rows
 * erased elsewhere, a business's own details, or money records whose customer
 * is a blank name once the account is gone.
 */
export const HOLDS_NOTHING_PERSONAL = new Set([
  'business_connect_accounts',
  'businesses',
  'campaigns',
  'checkout_attempts',
  'courier_markets',
  'courier_ratings',
  'courier_transfers',
  'delivery_assignment_releases',
  'delivery_cancellations',
  'delivery_offers',
  'delivery_retries',
  'delivery_routes',
  'dine_share_refunds',
  'dine_tab_shares',
  'handover_recoveries',
  'listing_merges',
  'loyalty_cards',
  'loyalty_points',
  'loyalty_stamps',
  'membership_passes',
  'order_issue_reimbursements',
  'order_referrals',
  'payment_reversals',
  'print_devices',
  'promo_redemptions',
  // The number is what keeps an opted-out phone from being texted again.
  'sms_opt_outs',
  'store_credits',
  'surplus_reservation_details',
  'surplus_reservations',
])

/** Erase what the models do not declare. Runs inside the account's erasure, before its own rows go. */
export async function erasePersonalTables(userId: number): Promise<void> {
  const reviewed = await reviewedBusinesses(userId)
  for (const [table, rule] of Object.entries(personalTables(userId)))
    await eraseRows(table, rule)

  for (const { business_id } of reviewed)
    await recomputeRating(Number(business_id))
}

/** What the models do not declare, for the person's own copy of their data. */
export async function exportPersonalTables(userId: number): Promise<Record<string, unknown[]>> {
  const found: Record<string, unknown[]> = {}
  for (const [table, rule] of Object.entries(personalTables(userId))) {
    if (rule.export.length === 0)
      continue
    const mine = await exportRows(table, rule)
    if (mine.length > 0)
      found[table] = mine
  }
  return found
}
