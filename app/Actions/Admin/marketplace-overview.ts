import { db } from '@stacksjs/database/runtime'
import { marketplacePackingHolds } from '../Csa/boxes'
import { lockedHandoverRows } from '../Delivery/handovers'
import { openDeliveryRows } from '../Delivery/issues'
import { openCancellationPaymentRows } from '../Order/cancel'
import { supportNeedsAttention, supportProcessing } from '../Order/issues'
import { pendingFlagRows } from '../Review/moderation'

// Count the same rows as the work queues without loading buyer details,
// review text, or the recent and historical refund records.
export async function marketplaceOverview() {
  const [counts] = await db.unsafe(`
    SELECT
      (SELECT COUNT(*) ${openDeliveryRows}) + (SELECT COUNT(*) ${lockedHandoverRows}) AS deliveryIssues,
      (SELECT COUNT(*) FROM order_issues WHERE ${supportNeedsAttention}) AS orderSupport,
      (SELECT COUNT(*) ${openCancellationPaymentRows}) AS paymentReview,
      (SELECT COUNT(*) FROM order_issues WHERE ${supportProcessing}) AS processing,
      (SELECT COUNT(*) FROM claims WHERE status = 'pending') AS claims,
      (SELECT COUNT(*) ${pendingFlagRows}) AS reviewFlags
  `).execute() as Array<{ deliveryIssues: number, orderSupport: number, paymentReview: number, processing: number, claims: number, reviewFlags: number }>
  const holds = await marketplacePackingHolds()
  return { ...counts, farmBoxHolds: holds.reduce((sum, hold) => sum + hold.count, 0) }
}
