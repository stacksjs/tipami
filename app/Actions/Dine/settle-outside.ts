import type { RefundAllocation } from './refund-allocation'
import type { DinePaymentProvider } from './billing'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { ledgerDescription } from '../Money/entry-description'
import { reportProviderFailure } from '../Payment/provider-error'
import { loadDineProvider, recordDinePayment } from './billing'
import { allocateShare } from './refund-allocation'

/** The diner paid the restaurant itself, or the restaurant lets the share go. */
export type OutsideSettlement = 'paid_directly' | 'written_off'

export type OutsideResult = 'closed' | 'paid' | 'paying' | 'unavailable' | 'provider_unavailable'

/**
 * Close a share nobody will pay through Tipami, so the bill can close and the
 * shares that were paid can be settled.
 *
 * A checkout still open for the share is ended with Stripe first: closing it
 * here while a diner's card form still works would take their money for a
 * share the restaurant has already closed.
 */
export async function settleShareOutside(
  slug: string,
  tabId: number,
  number: number,
  how: OutsideSettlement,
  userId: number,
  loadProvider: () => Promise<DinePaymentProvider | null> = loadDineProvider,
): Promise<OutsideResult> {
  const share = await db.selectFrom('dine_tab_shares')
    .innerJoin('tabs', 'tabs.id', '=', 'dine_tab_shares.tab_id')
    .innerJoin('businesses', 'businesses.id', '=', 'tabs.business_id')
    .where('businesses.slug', '=', slug).where('businesses.deleted_at', 'is', null)
    .where('tabs.id', '=', tabId).where('tabs.status', '=', 'awaiting_payment')
    .where('dine_tab_shares.share_number', '=', number)
    .where('dine_tab_shares.paid_at', 'is', null).where('dine_tab_shares.closed_outside', 'is', null)
    .select(['dine_tab_shares.id', 'dine_tab_shares.stripe_checkout_id', 'dine_tab_shares.checkout_attempt', 'dine_tab_shares.checkout_expires_at'])
    .executeTakeFirst() as { id: number, stripe_checkout_id: string | null, checkout_attempt: string | null, checkout_expires_at: number | null } | undefined
  if (!share)
    return 'unavailable'

  if (share.stripe_checkout_id) {
    try {
      const provider = await loadProvider()
      if (!provider)
        return 'provider_unavailable'
      let session = await provider.retrieve(share.stripe_checkout_id)
      if (session.status === 'open')
        session = await provider.expire(share.stripe_checkout_id)
      if (session.status === 'complete')
        return await recordDinePayment(session) ? 'paid' : 'paying'
      if (session.status !== 'expired')
        return 'provider_unavailable'
    }
    catch (error) {
      reportProviderFailure('Could not end the checkout of a table share being closed', error, { dineTabShareId: share.id })
      return 'provider_unavailable'
    }
  }
  else if (share.checkout_attempt && Number(share.checkout_expires_at) > Date.now() / 1000) {
    // Stripe may be opening this checkout right now, and there is no id to end it by.
    return 'paying'
  }

  return await db.transaction(async () => {
    const current = await db.selectFrom('dine_tab_shares').where('id', '=', share.id)
      .select(['checkout_attempt', 'paid_at', 'closed_outside']).executeTakeFirst()
    if (!current || current.closed_outside)
      return 'unavailable'
    if (current.paid_at)
      return 'paid'
    if (current.checkout_attempt !== share.checkout_attempt)
      return 'paying'

    await db.updateTable('dine_tab_shares').set({
      closed_outside: how, closed_outside_at: Math.floor(Date.now() / 1000), user_id: userId,
      stripe_checkout_id: null, checkout_attempt: null, checkout_expires_at: null,
    }).where('id', '=', share.id).execute()
    await closeSettledTab(tabId)
    return 'closed'
  }, sqliteWriteOptions())
}

/** Close a tab once every share is paid or closed by staff. Call it inside the transaction that settled one. */
export async function closeSettledTab(tabId: number): Promise<boolean> {
  const shares = await db.selectFrom('dine_tab_shares').where('tab_id', '=', tabId)
    .select(['id', 'share_number', 'paid_at', 'closed_outside', 'currency']).execute()
  if (!shares.length || shares.some(share => !share.paid_at && !share.closed_outside))
    return false

  const closed = await db.updateTable('tabs').set({ status: 'closed', closed_at: new Date().toISOString() })
    .where('id', '=', tabId).where('status', '=', 'awaiting_payment').returning('business_id').executeTakeFirst()
  if (!closed)
    return false

  const businessId = Number(closed.business_id)
  const rounds = await db.selectFrom('orders').where('tab_id', '=', tabId).where('status', '=', 'DELIVERED').select('id').execute()
  // A dine-in round's tip belongs to restaurant staff once their tab settles.
  await db.updateTable('ledger_entries').set({
    party_type: 'business', party_id: businessId, ...ledgerDescription('dine_staff_tip'),
  }).where('order_id', 'in', rounds.map(round => round.id))
    .where('party_type', '=', 'courier').where('party_id', '=', 0).where('kind', '=', 'tip').execute()

  for (const share of shares) {
    if (!share.closed_outside)
      continue
    const allocation = await allocateShare(tabId, businessId, share.share_number)
    if (allocation)
      await recordOutsideShare(Number(share.id), share.currency, share.closed_outside as OutsideSettlement, businessId, allocation)
    else
      log.error('A table share closed by staff does not match its ledger, so the restaurant balance was not adjusted', { tabId, dineTabShareId: share.id })
  }
  return true
}

/**
 * The rounds were credited to everybody as if Tipami had collected the whole
 * bill. It did not collect this share. If the diner paid the restaurant, the
 * restaurant already holds all of it, Tipami's fee and the tax included. If it
 * was written off, nobody has it.
 */
async function recordOutsideShare(shareId: number, currency: string, how: OutsideSettlement, businessId: number, allocation: RefundAllocation[]) {
  const rows = how === 'written_off'
    ? allocation
    : [...Map.groupBy(allocation, row => row.orderId)].map(([orderId, parts]) => ({
        orderId, partyType: 'business' as const, partyId: businessId, cents: parts.reduce((sum, part) => sum + part.cents, 0),
      }))
  await db.insertInto('ledger_entries').values(rows.filter(row => row.cents !== 0).map(row => ({
    uuid: crypto.randomUUID(), order_id: row.orderId, party_type: row.partyType, party_id: row.partyId,
    kind: 'adjustment' as const, amount_cents: -row.cents, currency,
    ...ledgerDescription(how === 'written_off' ? 'dine_written_off' : 'dine_paid_directly'),
    external_reference: `dine-share-outside:${shareId}:order:${row.orderId}:party:${row.partyType}`,
  }))).execute()
}
