import type { Stripe } from '@stacksjs/payments'
import type { LedgerDescriptionKey } from '../Money/entry-description'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { ledgerDescription } from '../Money/entry-description'

type Dispute = Pick<Stripe.Dispute, 'id' | 'amount' | 'currency' | 'status' | 'reason' | 'payment_intent'>
  & { evidence_details?: Pick<Stripe.Dispute.EvidenceDetails, 'due_by'> | null }
type Refund = Pick<Stripe.Refund, 'id' | 'amount' | 'currency' | 'status' | 'reason' | 'payment_intent' | 'metadata'>

export interface ReversalReader {
  dispute: (id: string) => Promise<Dispute>
  refund: (id: string) => Promise<Refund>
}

async function stripeReader(): Promise<ReversalReader> {
  const { stripe } = await import('@stacksjs/payments')
  return { dispute: id => stripe.disputes.retrieve(id), refund: id => stripe.refunds.retrieve(id) }
}

/** What every refund Tipami creates names in its metadata. One without any was made in the Stripe dashboard. */
const OWN_REFUND_KEYS = ['tipamiOrderIssue', 'tipamiCancellationId', 'smakeloCancellationId', 'tipamiDineRefund', 'tipamiOrderAdjustment', 'groupShareUuid']

const REFUND_EVENTS = new Set<string>(['refund.created', 'refund.updated', 'refund.failed', 'charge.refund.updated'])

/** Stripe holds the money from the moment a dispute opens until it is won. An inquiry (`warning_*`) holds nothing. */
function disputeHolds(status: string): boolean {
  return status === 'needs_response' || status === 'under_review' || status === 'lost'
}

/**
 * Record a dispute, or a refund made in the Stripe dashboard. Other events do nothing.
 *
 * Both endpoints that settle payments call this, and either may see any
 * platform payment. Stripe does not promise the order of its events, so the
 * object is read again rather than taken from the event.
 */
export async function recordReversalEvent(event: Pick<Stripe.Event, 'type'> & { data: { object: unknown } }, loadReader = stripeReader): Promise<void> {
  const { id, metadata } = event.data.object as { id: string, metadata?: Stripe.Metadata | null }
  if (event.type.startsWith('charge.dispute.')) {
    const dispute = await (await loadReader()).dispute(id)
    await recordReversal({
      ...dispute, kind: 'dispute', holds: disputeHolds(dispute.status), evidenceDueAt: dispute.evidence_details?.due_by || null,
    })
  }
  else if (REFUND_EVENTS.has(event.type) && !OWN_REFUND_KEYS.some(key => metadata?.[key])) {
    const refund = await (await loadReader()).refund(id)
    await recordReversal({
      ...refund, kind: 'refund', status: refund.status ?? 'pending', evidenceDueAt: null,
      holds: refund.status !== 'failed' && refund.status !== 'canceled',
    })
  }
}

type Reversal = Pick<Dispute, 'id' | 'amount' | 'currency' | 'payment_intent'>
  & { kind: 'dispute' | 'refund', status: string, reason: string | null, holds: boolean, evidenceDueAt: number | null }

/**
 * Tipami is out the money until the operator settles it with whoever is at
 * fault, so the platform carries it in the ledger. Nobody else's earnings
 * change here: a disputed meal was still cooked and delivered.
 */
async function recordReversal(reversal: Reversal): Promise<void> {
  const paymentId = typeof reversal.payment_intent === 'string' ? reversal.payment_intent : reversal.payment_intent?.id ?? null
  await db.transaction(async () => {
    const prior = await db.selectFrom('payment_reversals').where('stripe_reference', '=', reversal.id).selectAll().executeTakeFirst()
    const owner = prior ?? await paymentOwner(paymentId)
    const withdrawnCents = reversal.holds ? reversal.amount : 0
    const now = new Date().toISOString()
    const state = {
      amount_cents: reversal.amount,
      status: reversal.status,
      reason: reversal.reason?.slice(0, 100) ?? null,
      withdrawn_cents: withdrawnCents,
      evidence_due_at: reversal.evidenceDueAt,
    }
    if (!prior) {
      await db.insertInto('payment_reversals').values({
        ...state, uuid: crypto.randomUUID(), kind: reversal.kind, stripe_reference: reversal.id, stripe_payment_id: paymentId,
        order_id: owner.order_id, dine_tab_share_id: owner.dine_tab_share_id, currency: reversal.currency,
      }).execute()
    }
    else {
      await db.updateTable('payment_reversals').set({
        ...state, updated_at: now, ...(prior.status === reversal.status ? {} : { handled_at: null, user_id: null }),
      }).where('id', '=', prior.id).execute()
    }

    const change = withdrawnCents - Number(prior?.withdrawn_cents ?? 0)
    if (!change)
      return
    const key: LedgerDescriptionKey = reversal.kind === 'dispute'
      ? change > 0 ? 'payment_dispute' : 'payment_dispute_returned'
      : change > 0 ? 'outside_refund' : 'outside_refund_returned'
    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(), order_id: owner.order_id, party_type: 'platform', party_id: 0, kind: 'adjustment',
      amount_cents: -change, currency: reversal.currency, ...ledgerDescription(key), external_reference: `payment-reversal:${reversal.id}`,
    }).execute()
  }, sqliteWriteOptions())
}

/** The order or table share a Stripe payment was for. Neither for a subscription's payment. */
async function paymentOwner(paymentId: string | null): Promise<{ order_id: number | null, dine_tab_share_id: number | null }> {
  const [row] = paymentId
    ? await db.unsafe(`
        SELECT order_id, NULL AS dine_tab_share_id FROM payments WHERE payment_provider = 'stripe' AND transaction_id = ?
        UNION ALL SELECT order_id, NULL FROM order_adjustments WHERE payment_reference = ?
        UNION ALL SELECT NULL, id FROM dine_tab_shares WHERE stripe_payment_id = ?
        LIMIT 1
      `, [paymentId, paymentId, paymentId]).execute() as Array<{ order_id: number | null, dine_tab_share_id: number | null }>
    : []
  return { order_id: row?.order_id ?? null, dine_tab_share_id: row?.dine_tab_share_id ?? null }
}

/** Whether Stripe has already taken back some of what was paid for this order, or for the table it was part of. */
export async function paymentWasReversed(orderId: number): Promise<boolean> {
  const [row] = await db.unsafe(`
    SELECT 1 FROM payment_reversals AS reversal
    LEFT JOIN dine_tab_shares AS share ON share.id = reversal.dine_tab_share_id
    WHERE reversal.withdrawn_cents > 0
      AND (reversal.order_id = ? OR share.tab_id = (SELECT tab_id FROM orders WHERE id = ?))
    LIMIT 1
  `, [orderId, orderId]).execute() as unknown[]
  return row !== undefined
}

/** Reversals nobody has marked handled. */
export const openReversalRows = `
  FROM payment_reversals AS reversal
  LEFT JOIN dine_tab_shares AS share ON share.id = reversal.dine_tab_share_id
  LEFT JOIN tabs ON tabs.id = share.tab_id
  LEFT JOIN orders ON orders.id = reversal.order_id
  LEFT JOIN businesses ON businesses.id = COALESCE(orders.business_id, tabs.business_id)
  WHERE reversal.handled_at IS NULL
`

export interface OpenReversal {
  id: number
  kind: 'dispute' | 'refund'
  status: string
  reason: string | null
  reference: string
  orderId: number | null
  tabId: number | null
  businessName: string | null
  amountCents: number
  withdrawnCents: number
  currency: string
  evidenceDueAt: number | null
}

export async function openPaymentReversals(): Promise<OpenReversal[]> {
  return await db.unsafe(`
    SELECT reversal.id, reversal.kind, reversal.status, reversal.reason, reversal.stripe_reference AS reference,
      reversal.order_id AS orderId, share.tab_id AS tabId, businesses.name AS businessName,
      reversal.amount_cents AS amountCents, reversal.withdrawn_cents AS withdrawnCents, reversal.currency,
      reversal.evidence_due_at AS evidenceDueAt
    ${openReversalRows}
    ORDER BY reversal.evidence_due_at IS NULL, reversal.evidence_due_at, reversal.id
  `).execute() as unknown as OpenReversal[]
}

export async function markReversalHandled(id: number, userId: number): Promise<boolean> {
  const row = await db.updateTable('payment_reversals')
    .set({ handled_at: Math.floor(Date.now() / 1000), user_id: userId, updated_at: new Date().toISOString() })
    .where('id', '=', id).where('handled_at', 'is', null).returning('id').executeTakeFirst()
  return row !== undefined
}
