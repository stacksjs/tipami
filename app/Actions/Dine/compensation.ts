import { roundCreditsByBuyer, shareRefundAllocations, tabRefundTotals } from '../../Queries/Dine/compensation'
import { linkedBuyerCustomers } from '../Order/buyer-identity'

/**
 * What diners at a table have already been given back.
 *
 * Money returns in two ways: Tipami credit for a problem with a round, and the
 * restaurant refunding a share to its card. Each looks here before paying, so
 * one meal is never paid back twice.
 */

/** Whether refunding this share would pay its diner back twice, or the table more than it paid. */
export async function shareAlreadyCredited(tabId: number, share: { id: number, customerId: number | null, amountCents: number }): Promise<boolean> {
  const credits = await roundCreditsByBuyer(tabId)
  if (!credits.length)
    return false
  const payer = share.customerId === null ? [] : await linkedBuyerCustomers([share.customerId])
  if (credits.some(credit => payer.includes(Number(credit.customerId))))
    return true

  const [tab] = await tabRefundTotals(tabId, share.id)
  const credited = credits.reduce((sum, credit) => sum + Number(credit.cents), 0)
  return credited + Number(tab?.refunded ?? 0) + share.amountCents > Number(tab?.paid ?? 0)
}

/** What share refunds have returned, or are about to return, of one round. */
export async function roundRefundedCents(orderId: number): Promise<number> {
  const refunds = await shareRefundAllocations(orderId)
  // One whose ledger split is unknown may have been for any round, so it counts in full.
  return refunds.reduce((sum, refund) => sum + (refund.allocation
    ? (JSON.parse(refund.allocation) as Array<{ orderId: number, cents: number }>)
        .reduce((cents, row) => cents + (row.orderId === orderId ? row.cents : 0), 0)
    : Number(refund.amount_cents)), 0)
}
