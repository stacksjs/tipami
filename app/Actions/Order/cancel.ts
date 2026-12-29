import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { releaseCancelledBox } from '../Csa/boxes'
import { restoreOrderLoyaltyReward } from '../Loyalty/order-redemptions'
import { releaseOrderWalletCredit } from '../Loyalty/wallet-credit'
import { ledgerDescription } from '../Money/entry-description'
import { isSeparateTransferPlan, orderConnectPayment } from '../Payment/order-connect'
import type { PaymentReviewReason } from '../Payment/provider-error'
import { balanceOrderReversals } from '../Payment/reversals'
import { releasePromoRedemption } from './promo'
import { publishTrackingChange } from './tracking-stream'

export type CancellationPaymentState = 'none' | 'pending' | 'refunded' | 'review'

export type Cancellation = { id: number, payment_state: CancellationPaymentState }
type CancellationSource = 'delivery' | 'kitchen' | 'checkout'

export async function enqueueCancellationPayment(cancellationId: number, attempt = 0, delay = 0): Promise<void> {
  await storeJob('ReconcileDeliveryCancellation', {
    queue: 'delivery-refunds',
    payload: { cancellationId, attempt },
    delay,
    maxTries: 5,
    backoff: [5, 15, 60, 300],
  })
}

export async function findCancellation(column: 'order_id' | 'delivery_stop_id', value: number): Promise<Cancellation | undefined> {
  return await db.selectFrom('delivery_cancellations').where(column, '=', value)
    .select(['id', 'payment_state']).executeTakeFirst() as Cancellation | undefined
}

export async function cancellationRefundTenders(orderId: number, cancellationId: number) {
  const [row] = await db.unsafe(`
    SELECT EXISTS(
      SELECT 1 FROM order_wallet_allocations
      WHERE order_id = ? AND captured_at IS NOT NULL AND released_at IS NOT NULL
    ) AS wallet_restored,
    EXISTS(
      SELECT 1 FROM payments
      WHERE order_id = ? AND payment_provider = 'stripe' AND status = 'refunded' AND refund_amount > 0
      UNION ALL
      SELECT 1 FROM order_adjustments
      WHERE order_id = ? AND payment_reference IS NOT NULL AND status IN ('applied', 'paid')
        AND CASE WHEN json_valid(payload) THEN
          json_extract(payload, '$.refund.cents') > 0
          AND json_extract(payload, '$.refund.cancellation') = ?
          AND COALESCE(json_extract(payload, '$.refund.needsReview'), 0) = 0
        END
    ) AS card_refunded
  `, [orderId, orderId, orderId, cancellationId]).execute() as Array<{ wallet_restored: number, card_refunded: number }>

  return { walletRestored: Number(row?.wallet_restored) === 1, cardRefunded: Number(row?.card_refunded) === 1 }
}

/** Called in the transaction that just recorded a late Stripe intent. */
export async function reconcileLateCancellationPayment(orderId: number): Promise<void> {
  const cancellation = await findCancellation('order_id', orderId)
  if (!cancellation || cancellation.payment_state === 'pending' || cancellation.payment_state === 'review')
    return

  await db.updateTable('delivery_cancellations').set({ payment_state: 'pending' })
    .where('id', '=', cancellation.id).execute()
  await enqueueCancellationPayment(cancellation.id)
}

/**
 * Close an eligible order in the caller's write transaction. The workflow
 * that authorizes the cancellation also owns its status and dispatch checks.
 */
export async function recordOrderCancellation(
  orderId: number,
  userId: number | null,
  failedStopId: number | null = null,
  source: CancellationSource = failedStopId === null ? 'kitchen' : 'delivery',
): Promise<Cancellation> {
  const prior = await findCancellation('order_id', orderId)
  if (prior)
    return prior

  const payment = await db.selectFrom('payments').where('order_id', '=', orderId).select('id').executeTakeFirst()
  const plan = await orderConnectPayment(orderId)
  const merchantTransfer = plan && isSeparateTransferPlan(plan) && (plan.transfer_started_at || plan.stripe_transfer_id)
  const paymentState = payment || merchantTransfer ? 'pending' : 'none'
  const cancellation = await db.insertInto('delivery_cancellations').values({
    uuid: crypto.randomUUID(),
    order_id: orderId,
    delivery_stop_id: failedStopId,
    user_id: userId,
    source,
    payment_state: paymentState,
  }).returning('id').executeTakeFirstOrThrow()
  const id = Number(cancellation.id)

  await db.updateTable('orders').set({ status: 'CANCELLED', updated_at: new Date().toISOString() })
    .where('id', '=', orderId).execute()
  if (plan && isSeparateTransferPlan(plan) && !merchantTransfer) {
    await db.updateTable('order_connect_payments').set({
      transfer_state: null, transfer_review_reason: null, transfer_review_detail: null,
    }).where('id', '=', plan.id).where('transfer_started_at', 'is', null).where('stripe_transfer_id', 'is', null)
      .where('transfer_state', 'in', ['awaiting_balance', 'awaiting_confirmation', 'review']).execute()
  }
  await releaseCancelledBox(orderId)
  await releaseOrderWalletCredit(orderId)
  await restoreOrderLoyaltyReward(orderId)
  await releasePromoRedemption(orderId)
  await db.updateTable('delivery_offers').set({ status: 'withdrawn', updated_at: new Date().toISOString() })
    .where('order_id', '=', orderId).where('status', '=', 'pending').execute()

  await db.updateTable('order_issues').set({ status: 'refund_superseded' })
    .where('order_id', '=', orderId).where('status', '=', 'refund_pending').execute()

  // Claw back already-issued self-serve issue or substitution store credits on full cancellation
  // so a cancelled order cannot pay out both a 100% refund and 100% wallet credit.
  const issuedIssueCredits = await db.selectFrom('order_issues')
    .where('order_id', '=', orderId)
    .where('status', '=', 'credit_issued')
    .select(['id', 'customer_id', 'approved_cents'])
    .execute() as Array<{ id: number, customer_id: number, approved_cents: number }>
  const priorCreditRows = await db.selectFrom('store_credits')
    .where('order_id', '=', orderId)
    .where('amount_cents', '>', 0)
    .select(['customer_id', 'amount_cents', 'currency', 'reason'])
    .execute() as Array<{ customer_id: number, amount_cents: number, currency: string, reason: string }>
  const clawbackRows = priorCreditRows.filter(row =>
    row.reason.includes('issue credit') || row.reason.includes('item substitution credit'),
  )
  for (const creditRow of clawbackRows) {
    await db.insertInto('store_credits').values({
      uuid: crypto.randomUUID(),
      customer_id: Number(creditRow.customer_id),
      business_id: null,
      amount_cents: -Math.abs(Number(creditRow.amount_cents)),
      currency: String(creditRow.currency ?? 'usd'),
      reason: `Order #${orderId} cancellation credit reversal`,
      order_id: orderId,
    } as never).executeTakeFirst()
  }
  if (issuedIssueCredits.length > 0) {
    await db.updateTable('order_issues').set({ status: 'credit_superseded' })
      .where('order_id', '=', orderId).where('status', '=', 'credit_issued').execute()
  }

  // Confirmed support debits are already included in the full reversal.
  const supportDebits = await db.unsafe(`
    SELECT id, party_type, party_id, amount_cents, currency FROM ledger_entries
    WHERE order_id = ? AND kind = 'refund'
      AND (external_reference LIKE 'support-refund:%' OR external_reference LIKE 'support-credit:%')
  `, [orderId]).execute() as Array<{ id: number, party_type: 'business' | 'courier' | 'platform' | 'tax', party_id: number, amount_cents: number, currency: string }>
  if (supportDebits.length) {
    await db.insertInto('ledger_entries').values(supportDebits.map(row => ({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: row.party_type,
      party_id: row.party_id,
      kind: 'refund' as const,
      amount_cents: -row.amount_cents,
      currency: row.currency,
      description: 'Support refund included in full cancellation',
      external_reference: `delivery-cancellation:${id}:support:${row.id}`,
    }))).execute()
  }

  // The restaurant paid for the credit on a swapped or removed dish. The credit
  // is taken back above, so what it was charged comes back too.
  const substitutionDebits = await db.selectFrom('ledger_entries').where('order_id', '=', orderId)
    .where('external_reference', 'like', 'substitution:%')
    .select(['id', 'party_type', 'party_id', 'amount_cents', 'currency']).execute()
  if (substitutionDebits.length) {
    await db.insertInto('ledger_entries').values(substitutionDebits.map(row => ({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: row.party_type,
      party_id: row.party_id,
      kind: 'adjustment' as const,
      amount_cents: -row.amount_cents,
      currency: row.currency,
      description: 'Item substitution credit reversed by the cancellation',
      external_reference: `delivery-cancellation:${id}:substitution:${row.id}`,
    }))).execute()
  }

  // Marketplace courier rows become unearned. Merchant delivery credits are reversed.
  const order = await db.selectFrom('orders').where('id', '=', orderId).select(['merchant_delivery', 'checkout_wallet_cents']).executeTakeFirst()
  const reversibleKinds: Array<'order_revenue' | 'service_fee' | 'tax_collected' | 'tax_withheld' | 'delivery_fee' | 'tip'> = [
    'order_revenue',
    'service_fee',
    'tax_collected',
    'tax_withheld',
  ]
  if (Number(order?.merchant_delivery) === 1)
    reversibleKinds.push('delivery_fee', 'tip')

  const amounts = await db.selectFrom('ledger_entries')
    .where('order_id', '=', orderId)
    .where('kind', 'in', reversibleKinds)
    .where('party_type', 'in', ['business', 'platform', 'tax'])
    .select(['id', 'party_type', 'party_id', 'amount_cents', 'currency'])
    .execute() as Array<{ id: number, party_type: 'business' | 'platform' | 'tax', party_id: number, amount_cents: number, currency: string }>

  if (order?.checkout_wallet_cents) {
    const funding = await db.selectFrom('ledger_entries').where('order_id', '=', orderId)
      .where('party_type', '=', 'platform').where('kind', '=', 'adjustment')
      .where('description_key', '=', 'checkout_wallet_funding').where('external_reference', '=', `checkout-wallet:${orderId}`)
      .select(['id', 'party_id', 'amount_cents', 'currency']).executeTakeFirst()
    if (funding)
      amounts.push({ ...funding, party_type: 'platform' })
  }

  if (amounts.length) {
    await db.insertInto('ledger_entries').values(amounts.map(row => ({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: row.party_type,
      party_id: row.party_id,
      kind: 'refund',
      amount_cents: -row.amount_cents,
      currency: row.currency,
      ...ledgerDescription('order_cancellation'),
      external_reference: `delivery-cancellation:${id}:entry:${row.id}`,
    }))).execute()
  }

  await balanceOrderReversals(orderId)

  if (paymentState === 'pending')
    await enqueueCancellationPayment(id)

  return { id, payment_state: paymentState }
}

export async function retryCancellationPayment(cancellationId: number): Promise<boolean> {
  const orderId = await db.transaction(async () => {
    const cancellation = await db.selectFrom('delivery_cancellations').where('id', '=', cancellationId)
      .select(['id', 'order_id', 'payment_state']).executeTakeFirst()
    if (!cancellation || (cancellation.payment_state !== 'review' && cancellation.payment_state !== 'pending'))
      return null
    if (cancellation.payment_state === 'review') {
      await db.updateTable('delivery_cancellations').set({ payment_state: 'pending', review_reason: null, review_detail: null, updated_at: new Date().toISOString() })
        .where('id', '=', cancellation.id).execute()
      await enqueueCancellationPayment(cancellation.id)
    }
    return Number(cancellation.order_id)
  }, sqliteWriteOptions())

  await publishTrackingChange(orderId)
  return orderId !== null
}

type CancellationPaymentRow<State extends CancellationPaymentState> = {
  id: number
  orderId: number
  businessName: string | null
  source: CancellationSource
  paymentState: State
  totalCents: number
  currency: string
  /** Why the refund is in review, and the provider's words for it; null outside review. */
  reviewReason: PaymentReviewReason | null
  reviewDetail: string | null
}

const cancelledOrderRows = `
    FROM delivery_cancellations AS cancellation
    JOIN orders ON orders.id = cancellation.order_id
    LEFT JOIN businesses ON businesses.id = orders.business_id
    WHERE orders.status IN ('CANCELLED', 'REFUNDED')
`

export const openCancellationPaymentRows = `${cancelledOrderRows} AND cancellation.payment_state IN ('pending', 'review')`

const cancellationPaymentFields = `
    SELECT cancellation.id, orders.id AS orderId, businesses.name AS businessName,
      cancellation.source, cancellation.payment_state AS paymentState,
      cancellation.review_reason AS reviewReason, cancellation.review_detail AS reviewDetail,
      orders.total_amount AS totalCents, lower(orders.currency) AS currency
`

export async function cancellationPayments() {
  return await db.unsafe(`${cancellationPaymentFields} ${openCancellationPaymentRows}
    ORDER BY CASE cancellation.payment_state WHEN 'review' THEN 0 ELSE 1 END, cancellation.id
  `).execute() as CancellationPaymentRow<'pending' | 'review'>[]
}

export async function cancellationPaymentForOrder(orderId: number) {
  const [payment] = await db.unsafe(`${cancellationPaymentFields} ${cancelledOrderRows}
    AND orders.id = ?
  `, [orderId]).execute() as CancellationPaymentRow<CancellationPaymentState>[]
  if (!payment)
    return null

  return {
    orderId: payment.orderId,
    businessName: payment.businessName,
    paymentState: payment.paymentState,
    // Why a refund is in review, which the operations lookup shows beside it.
    reviewReason: payment.reviewReason,
    reviewDetail: payment.reviewDetail,
    refund: payment.paymentState === 'refunded' ? await cancellationRefundTenders(orderId, payment.id) : null,
  }
}
