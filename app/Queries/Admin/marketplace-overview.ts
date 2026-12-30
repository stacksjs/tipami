import { executeSql, sql } from '@stacksjs/database/runtime'
import { lockedHandoverRows } from '../Delivery/handovers'
import { openDeliveryRows } from '../Delivery/issues'
import { openCancellationPaymentRows } from '../Order/cancel'
import { unplacedGroupPaymentRows } from '../Order/group-abandonment'
import { supportNeedsAttention, supportProcessing } from '../Order/issues'
import { pendingDestinationRows } from '../Payment/destination-settlement'
import { openReversalRows } from '../Payment/reversals'
import { heldReviewRows, pendingFlagRows } from '../Review/moderation'

interface MarketplaceCounts {
  deliveryIssues: number
  orderSupport: number
  paymentReview: number
  groups: number
  destination: number
  reversals: number
  processing: number
  claims: number
  reviewFlags: number
}

export async function marketplaceCounts(ids: number[] | null) {
  // Bind the scope once. Repeating a large list for every badge can exceed
  // SQLite's per-statement parameter limit even though each queue fits.
  const scope = ids === null ? sql`` : sql`
    WITH overview_businesses AS (SELECT id FROM businesses WHERE id IN (${sql.list(ids)}))
  `
  const only = (column: string) => ids === null ? sql`` : sql` AND ${sql.ref(column)} IN (SELECT id FROM overview_businesses)`
  const scopedIssues = ids === null ? sql`` : sql` AND order_id IN (SELECT id FROM orders WHERE business_id IN (SELECT id FROM overview_businesses))`
  const [counts] = await executeSql<MarketplaceCounts>(sql`
    ${scope}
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
  `)
  return counts
}
