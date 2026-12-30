import { db } from '@stacksjs/database/runtime'
import { marketplaceCounts } from '../../Queries/Admin/marketplace-overview'
import { marketplacePackingHolds } from '../Csa/boxes'
import { marketplaceDineRefundRows } from '../Dine/refunds'
import { pendingWalletTransferRows } from '../Payment/wallet-transfer'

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
  const ids = scope ? [...scope.businesses].filter(id => Number.isSafeInteger(id) && id > 0) : []
  const counts = await marketplaceCounts(scope ? ids : null)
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
