import { db } from '@stacksjs/database/runtime'
import { marketplacePackingHolds } from '../Csa/boxes'
import { lockedHandoverRows } from '../Delivery/handovers'
import { openDeliveryRows } from '../Delivery/issues'
import { marketplaceDineRefundRows } from '../Dine/refunds'
import { openCancellationPaymentRows } from '../Order/cancel'
import { unplacedGroupPaymentRows } from '../Order/group-abandonment'
import { supportNeedsAttention, supportProcessing } from '../Order/issues'
import { pendingDestinationRows } from '../Payment/destination-settlement'
import { pendingWalletTransferRows } from '../Payment/wallet-transfer'
import { heldReviewRows, pendingFlagRows } from '../Review/moderation'

// Count the same rows as the work queues without loading buyer details,
// review text, or the recent and historical refund records.
export async function marketplaceOverview() {
  const [counts] = await db.unsafe(`
    SELECT
      (SELECT COUNT(*) ${openDeliveryRows}) + (SELECT COUNT(*) ${lockedHandoverRows}) AS deliveryIssues,
      (SELECT COUNT(*) FROM order_issues WHERE ${supportNeedsAttention}) AS orderSupport,
      (SELECT COUNT(*) ${openCancellationPaymentRows}) AS paymentReview,
      (SELECT COUNT(*) FROM (SELECT 1 ${unplacedGroupPaymentRows})) AS groups,
      (SELECT COUNT(*) ${pendingDestinationRows}) AS destination,
      (SELECT COUNT(*) FROM order_issues WHERE ${supportProcessing}) AS processing,
      (SELECT COUNT(*) FROM claims WHERE status = 'pending') AS claims,
      (SELECT COUNT(*) ${pendingFlagRows}) + (SELECT COUNT(*) ${heldReviewRows}) AS reviewFlags
  `).execute() as Array<{ deliveryIssues: number, orderSupport: number, paymentReview: number, groups: number, destination: number, processing: number, claims: number, reviewFlags: number }>
  const wallet = await pendingWalletTransferRows().count()
  const dineIn = await marketplaceDineRefundRows().count()
  const holds = await marketplacePackingHolds()
  return { ...counts, wallet, dineIn, farmBoxHolds: holds.reduce((sum, hold) => sum + hold.count, 0) }
}
