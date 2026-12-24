import { db } from '@stacksjs/database/runtime'
import { linkedBuyerCustomers } from '../Order/buyer-identity'

/**
 * What diners at a table have already been given back.
 *
 * Money returns in two ways: Tipami credit for a problem with a round, and the
 * restaurant refunding a share to its card. Each looks here before paying, so
 * one meal is never paid back twice.
 */

/** Credit given for problems with a tab's rounds, by the buyer who holds it. Referral and other credit does not count. */
async function creditByBuyer(tabId: number): Promise<Array<{ customerId: number, cents: number }>> {
  return await db.unsafe(`
    SELECT credit.customer_id AS customerId, SUM(credit.amount_cents) AS cents
    FROM store_credits AS credit JOIN orders ON orders.id = credit.order_id
    WHERE orders.tab_id = ? AND orders.status = 'DELIVERED' AND credit.amount_cents > 0
      AND (credit.reason LIKE '%issue credit%' OR credit.reason LIKE '%item substitution credit%')
    GROUP BY credit.customer_id
  `, [tabId]).execute() as Array<{ customerId: number, cents: number }>
}

/** Whether refunding this share would pay its diner back twice, or the table more than it paid. */
export async function shareAlreadyCredited(tabId: number, share: { id: number, customerId: number | null, amountCents: number }): Promise<boolean> {
  const credits = await creditByBuyer(tabId)
  if (!credits.length)
    return false
  const payer = share.customerId === null ? [] : await linkedBuyerCustomers([share.customerId])
  if (credits.some(credit => payer.includes(Number(credit.customerId))))
    return true

  const [tab] = await db.unsafe(`
    SELECT SUM(shares.amount_cents) AS paid, SUM(CASE WHEN refund.id IS NOT NULL AND shares.id <> ? THEN shares.amount_cents ELSE 0 END) AS refunded
    FROM dine_tab_shares AS shares
    LEFT JOIN dine_share_refunds AS refund ON refund.dine_tab_share_id = shares.id AND COALESCE(refund.review_reason, '') NOT IN ('failed', 'credited')
    WHERE shares.tab_id = ? AND shares.paid_at IS NOT NULL
  `, [share.id, tabId]).execute() as Array<{ paid: number | null, refunded: number | null }>
  const credited = credits.reduce((sum, credit) => sum + Number(credit.cents), 0)
  return credited + Number(tab?.refunded ?? 0) + share.amountCents > Number(tab?.paid ?? 0)
}

/** What share refunds have returned, or are about to return, of one round. */
export async function roundRefundedCents(orderId: number): Promise<number> {
  const refunds = await db.unsafe(`
    SELECT refund.allocation, refund.amount_cents FROM dine_share_refunds AS refund
    JOIN dine_tab_shares AS share ON share.id = refund.dine_tab_share_id
    JOIN orders ON orders.tab_id = share.tab_id
    WHERE orders.id = ? AND COALESCE(refund.review_reason, '') NOT IN ('failed', 'credited')
  `, [orderId]).execute() as Array<{ allocation: string | null, amount_cents: number }>
  // One whose ledger split is unknown may have been for any round, so it counts in full.
  return refunds.reduce((sum, refund) => sum + (refund.allocation
    ? (JSON.parse(refund.allocation) as Array<{ orderId: number, cents: number }>)
        .reduce((cents, row) => cents + (row.orderId === orderId ? row.cents : 0), 0)
    : Number(refund.amount_cents)), 0)
}
