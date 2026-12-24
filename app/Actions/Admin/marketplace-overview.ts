import { db } from '@stacksjs/database/runtime'
import { marketplacePackingHolds } from '../Csa/boxes'
import { lockedHandoverRows } from '../Delivery/handovers'
import { openDeliveryRows } from '../Delivery/issues'
import { marketplaceDineRefundRows } from '../Dine/refunds'
import { openCancellationPaymentRows } from '../Order/cancel'
import { unplacedGroupPaymentRows } from '../Order/group-abandonment'
import { supportNeedsAttention, supportProcessing } from '../Order/issues'
import { pendingDestinationRows } from '../Payment/destination-settlement'
import { openReversalRows } from '../Payment/reversals'
import { pendingWalletTransferRows } from '../Payment/wallet-transfer'
import { heldReviewRows, pendingFlagRows } from '../Review/moderation'

/**
 * Narrows every count to some businesses' rows, and the claims to some
 * claimants: the public demo operator's scope (see Account/demo-scope.ts),
 * so its badges count what its queues show.
 */
export interface OverviewScope {
  businesses: ReadonlySet<number>
  claimant: (email: string) => boolean
}

// Count the same rows as the work queues without loading buyer details,
// review text, or the recent and historical refund records.
export async function marketplaceOverview(scope: OverviewScope | null = null) {
  // Ids read from the database, inlined as integers so each fragment can carry its own copy.
  const ids = scope ? [...scope.businesses].filter(id => Number.isSafeInteger(id) && id > 0) : []
  const only = (column: string) => scope ? ` AND ${column} IN (${ids.join(', ') || 'NULL'})` : ''
  const scopedIssues = scope ? ` AND order_id IN (SELECT id FROM orders WHERE business_id IN (${ids.join(', ') || 'NULL'}))` : ''
  const [counts] = await db.unsafe(`
    SELECT
      (SELECT COUNT(*) ${openDeliveryRows}${only('businesses.id')}) + (SELECT COUNT(*) ${lockedHandoverRows}${only('businesses.id')}) AS deliveryIssues,
      (SELECT COUNT(*) FROM order_issues WHERE (${supportNeedsAttention})${scopedIssues}) AS orderSupport,
      (SELECT COUNT(*) ${openCancellationPaymentRows}${only('orders.business_id')}) AS paymentReview,
      (SELECT COUNT(*) FROM (SELECT g.business_id AS business ${unplacedGroupPaymentRows}) WHERE 1 = 1${only('business')}) AS groups,
      (SELECT COUNT(*) ${pendingDestinationRows}${only('o.business_id')}) AS destination,
      (SELECT COUNT(*) ${openReversalRows}${only('businesses.id')}) AS reversals,
      (SELECT COUNT(*) FROM order_issues WHERE (${supportProcessing})${scopedIssues}) AS processing,
      (SELECT COUNT(*) FROM claims WHERE status = 'pending') AS claims,
      (SELECT COUNT(*) ${pendingFlagRows}${only('b.id')}) + (SELECT COUNT(*) ${heldReviewRows}${only('b.id')}) AS reviewFlags
  `).execute() as Array<{ deliveryIssues: number, orderSupport: number, paymentReview: number, groups: number, destination: number, reversals: number, processing: number, claims: number, reviewFlags: number }>
  // A claim belongs to its claimant, not a business, so the scope decides it by address.
  const claims = scope
    ? (await db.selectFrom('claims').where('status', '=', 'pending').select(['claimant_email']).execute() as Array<{ claimant_email: string }>)
        .filter(claim => scope.claimant(claim.claimant_email)).length
    : Number(counts?.claims ?? 0)
  const wallet = scope && !ids.length ? 0 : await (scope ? pendingWalletTransferRows().where('orders.business_id', 'in', ids) : pendingWalletTransferRows()).count()
  const dineIn = scope && !ids.length ? 0 : await (scope ? marketplaceDineRefundRows().where('businesses.id', 'in', ids) : marketplaceDineRefundRows()).count()
  const holds = await marketplacePackingHolds(new Date(), scope?.businesses ?? null)
  return { ...counts, claims, wallet, dineIn, farmBoxHolds: holds.reduce((sum, hold) => sum + hold.count, 0) }
}
