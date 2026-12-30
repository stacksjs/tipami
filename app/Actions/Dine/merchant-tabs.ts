import { db } from '@stacksjs/database'
import { abandonEmptyTab, merchantTabTotals } from '../../Queries/Dine/merchant-tabs'
import { restaurantSettledTabIds } from './refunds'

export async function merchantTabs(slug: string) {
  const rows = await merchantTabTotals(slug)

  const awaiting = rows.filter(row => row.status === 'awaiting_payment').map(row => row.id)
  const unpaid = awaiting.length
    ? await db.selectFrom('dine_tab_shares').where('tab_id', 'in', awaiting).where('paid_at', 'is', null).where('closed_outside', 'is', null)
        .orderBy('share_number', 'asc').select(['tab_id', 'share_number', 'amount_cents']).execute()
    : []
  const settledTabs = await restaurantSettledTabIds(slug, rows.filter(row => row.status === 'closed').map(row => row.id))
  return rows.map(row => ({
    ...row,
    canCloseEmpty: Boolean(row.canCloseEmpty),
    hasPayments: settledTabs.has(row.id),
    remainingCents: Math.max(0, row.totalCents - row.paidCents - row.outsideCents),
    unpaidShares: unpaid.filter(share => share.tab_id === row.id).map(share => ({ number: share.share_number, amountCents: share.amount_cents })),
  }))
}

/** A scan with no order, or only cancelled ones, can be closed while keeping the original tab record. */
export async function closeEmptyMerchantTab(slug: string, id: number) {
  if (!Number.isSafeInteger(id) || id < 1)
    return false

  const now = new Date().toISOString()
  const changed = await abandonEmptyTab(id, slug, now)
  return changed.length > 0
}
