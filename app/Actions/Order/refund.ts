import { groupPaymentLinks } from './group-settlement'
import type { Stripe } from '@stacksjs/payments'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { paymentNotice } from '../Payment/checkout'
import type { ConnectRefund, ReadTransferReversal } from '../Payment/connect-support-refund'
import { verifyLinkedTransferReversals } from '../Payment/connect-support-refund'
import type { ReadConnectFunds } from '../Payment/order-connect'
import { connectFee, connectIntentMatches, isSeparateTransferPlan, orderConnectPayment, readStripeConnectFunds, recordConnectFunds, verifyConnectFunds } from '../Payment/order-connect'
import { balanceOrderReversals } from '../Payment/reversals'
import type { WalletCancellationOutcome } from '../Payment/wallet-transfer-cancellation'
import { reconcileWalletCancellation, recordWalletCancellation } from '../Payment/wallet-transfer-cancellation'
import type { WalletReversalProvider } from '../Payment/wallet-transfer-provider'
import { originalOrderCashCents } from './adjustment-charges'
import { enqueueCancellationPayment, retryCancellationPayment } from './cancel'
import { reimbursementsForOrder } from './support-refund-settlement'
import { publishTrackingChange } from './tracking-stream'
import { isExpectedStripeMode } from '../Payment/stripe-mode'
import type { PaymentReviewNote, ProviderFailure } from '../Payment/provider-error'
import { paymentReviewNote, reportProviderFailure } from '../Payment/provider-error'

export type RefundIntent = Pick<Stripe.PaymentIntent, 'id' | 'amount' | 'amount_received' | 'currency' | 'livemode'
  | 'metadata' | 'status' | 'transfer_data' | 'latest_charge' | 'application_fee_amount'> & Partial<Pick<Stripe.PaymentIntent, 'transfer_group' | 'on_behalf_of'>>
type Refund = Omit<ConnectRefund, 'payment_intent'> & Partial<Pick<ConnectRefund, 'payment_intent'>> & Partial<Pick<Stripe.Refund, 'failure_reason'>>
type GroupPayment = { groupId: number, shareUuid: string }
type PaymentRow = { share?: GroupPayment, id: number, transaction_id?: string | null, payment_provider: string | null, amount: number, currency: string }
type ChargedChange = { id: number, uuid: string, amount_cents: number, payment_reference: string, payload: string }
type CancellationOrder = { id: number, uuid: string, order_id: number, order_uuid: string, currency: string, total_amount: number }
type MatchedFunds = Extract<Awaited<ReturnType<typeof verifyConnectFunds>>, { state: 'matched' }>
type PaymentOutcome
  = | { state: 'pending' }
    | { state: 'review', note?: PaymentReviewNote }
    | { state: 'resolved', refundedCents: number, funds?: MatchedFunds }

/** Stripe failed a refund it will not retry: its `failure_reason` is the queue's explanation. */
function failedRefundNote(refunds: Refund[]): PaymentReviewNote {
  const failed = refunds.filter(refund => refund.status === 'failed' || refund.status === 'canceled')
  const reason = failed.map(refund => refund.failure_reason).find(Boolean) ?? 'unknown'
  return { reason: 'provider_refused', detail: `refund_failed: ${reason}`.slice(0, 500) }
}

export interface OrderRefundProvider {
  intent: (id: string) => Promise<RefundIntent>
  cancel: (id: string, cancellationId: string) => Promise<RefundIntent>
  refunds: (id: string) => Promise<Refund[]>
  connectFunds?: ReadConnectFunds
  connectRounding?: {
    read: ReadTransferReversal
    reverse: (transferId: string, amount: number, cancellationId: string) => Promise<void>
  }
  refund: (intent: RefundIntent, amount: number, cancellationId: string, failedRefunds: string[]) => Promise<Refund>
}

async function stripeRefundProvider(readOptions?: Stripe.RequestOptions): Promise<OrderRefundProvider | null> {
  if (!paymentNotice().configured)
    return null

  const { stripe, stacksIdempotencyKey, connectRefundParams } = await import('@stacksjs/payments')
  return {
    intent: id => stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] }, readOptions),
    connectFunds: readStripeConnectFunds,
    connectRounding: {
      read: (transferId, reversalId) => stripe.transfers.retrieveReversal(transferId, reversalId),
      reverse: async (transferId, amount, cancellationId) => {
        await stripe.transfers.createReversal(transferId, {
          amount, refund_application_fee: false, metadata: { tipamiCancellationId: cancellationId },
        }, { idempotencyKey: stacksIdempotencyKey('tipami.delivery.refund-rounding', cancellationId, transferId, String(amount)) })
      },
    },
    cancel: (id, cancellationId) => stripe.paymentIntents.cancel(id, {}, {
      idempotencyKey: stacksIdempotencyKey('tipami.delivery.cancel', cancellationId, id),
    }),
    refunds: async (id) => {
      const refunds: Refund[] = []
      for await (const refund of stripe.refunds.list({ payment_intent: id, limit: 100 }, readOptions))
        refunds.push(refund)
      return refunds
    },
    refund: (intent, amount, cancellationId, failedRefunds) => stripe.refunds.create(
      connectRefundParams(intent, { amount, metadata: { tipamiCancellationId: cancellationId } }),
      { idempotencyKey: stacksIdempotencyKey('tipami.delivery.refund', cancellationId, intent.id, String(amount), failedRefunds.join(',')) },
    ),
  }
}

export function matchesOriginalOrderIntent(
  intent: RefundIntent,
  payment: Pick<PaymentRow, 'transaction_id' | 'amount' | 'currency' | 'share'>,
  order: Pick<CancellationOrder, 'order_id' | 'order_uuid' | 'currency' | 'total_amount'>,
  adjustment?: string,
): boolean {
  const belongs = payment.share
    ? !adjustment && !intent.transfer_data && !intent.application_fee_amount
      && intent.metadata.groupOrderId === String(payment.share.groupId) && intent.metadata.groupShareUuid === payment.share.shareUuid
    : intent.metadata.orderId === String(order.order_id) && intent.metadata.orderUuid === order.order_uuid
  return belongs && isExpectedStripeMode(intent) && intent.id === payment.transaction_id
    && intent.amount === order.total_amount && intent.amount === payment.amount
    && intent.currency === order.currency.toLowerCase() && intent.currency === payment.currency.toLowerCase()
    && (intent.metadata.orderAdjustment || undefined) === adjustment
}

/** Which cancellation a refund belongs to. Refunds made before the rename carry the old key. */
function cancellationOf(refund: Pick<Refund, 'metadata'>): string | undefined {
  return refund.metadata?.tipamiCancellationId ?? refund.metadata?.smakeloCancellationId
}

function refundRetryBlock(refunds: Refund[]): 'dispute' | 'card_unavailable' | null {
  if (refunds.some(refund => refund.status === 'failed' && refund.failure_reason === 'charge_for_pending_refund_disputed'))
    return 'dispute'
  if (refunds.some(refund => refund.status === 'failed'
    && (refund.failure_reason === 'expired_or_canceled_card' || refund.failure_reason === 'lost_or_stolen_card')))
    return 'card_unavailable'
  return null
}

function refundMatchesCharge(refund: Refund, intent: RefundIntent): boolean {
  const intentId = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id
  return (!intentId || intentId === intent.id) && refund.currency === intent.currency
    && Number.isSafeInteger(refund.amount) && refund.amount > 0
}

function refundsMatchCharge(refunds: Refund[], intent: RefundIntent): boolean {
  return new Set(refunds.map(refund => refund.id)).size === refunds.length
    && refunds.every(refund => refundMatchesCharge(refund, intent))
}

async function verifiedOrderReimbursements(orderId: number, intent: RefundIntent, refunds: Refund[]): Promise<{ totalCents: number } | null> {
  const rows = await reimbursementsForOrder(orderId)
  if (!rows.length)
    return { totalCents: 0 }
  const seen = new Set<string>()
  let totalCents = 0
  for (const row of rows) {
    if (!Number.isSafeInteger(row.amountCents) || row.amountCents < 1 || row.currency !== intent.currency || seen.has(row.originalStripeRefundId))
      return null
    const failed = refunds.find(refund => refund.id === row.originalStripeRefundId)
    if (!failed || failed.status !== 'failed' || failed.amount !== row.amountCents
      || failed.currency !== intent.currency || failed.metadata?.tipamiOrderIssue !== row.issueUuid)
      return null
    seen.add(row.originalStripeRefundId)
    totalCents += row.amountCents
  }
  return { totalCents }
}

/** Move a cancelled order back to review if a verified card refund fails later. */
export async function recordCancellationRefundFailure(event: Stripe.Refund): Promise<boolean> {
  const cancellationUuid = cancellationOf(event)
  const intentId = typeof event.payment_intent === 'string' ? event.payment_intent : event.payment_intent?.id
  if (event.status !== 'failed' || !cancellationUuid || !intentId || !/^re_[a-z0-9]+$/i.test(event.id)
    || !Number.isSafeInteger(event.amount) || event.amount <= 0)
    return true

  const [charge] = await db.unsafe(`
    WITH cancelled_order AS (
      SELECT cancellation.id, cancellation.order_id, cancellation.payment_state, cancellation.updated_at,
        orders.uuid AS order_uuid, orders.currency, ${originalOrderCashCents} AS total_amount
      FROM delivery_cancellations AS cancellation
      JOIN orders ON orders.id = cancellation.order_id
      WHERE cancellation.uuid = ? AND cancellation.payment_state IN ('pending', 'refunded', 'review')
        AND orders.status IN ('CANCELLED', 'REFUNDED')
    )
    SELECT cancelled_order.*, payment.id AS payment_id, payment.amount, payment.currency AS payment_currency,
      NULL AS change_id, NULL AS change_uuid
    FROM cancelled_order
    JOIN payments AS payment ON payment.order_id = cancelled_order.order_id
      AND payment.transaction_id = ? AND payment.payment_provider = 'stripe'
    UNION ALL
    SELECT cancelled_order.*, NULL AS payment_id, change.amount_cents AS amount, cancelled_order.currency AS payment_currency,
      change.id AS change_id, change.uuid AS change_uuid
    FROM cancelled_order
    JOIN order_adjustments AS change ON change.order_id = cancelled_order.order_id
      AND change.payment_reference = ? AND change.status IN ('applied', 'paid')
  `, [cancellationUuid, intentId, intentId]).execute() as Array<{
    id: number, order_id: number, order_uuid: string, currency: string, total_amount: number,
    payment_state: string, updated_at: string | null, payment_id: number | null, amount: number, payment_currency: string,
    change_id: number | null, change_uuid: string | null,
  }>
  if (!charge || event.currency !== charge.currency.toLowerCase() || event.amount > charge.amount)
    return true

  const provider = await stripeRefundProvider()
  if (!provider)
    return false
  const intent = await provider.intent(intentId)
  const charges = await cancellationCharges(charge.order_id, charge.total_amount)
  if (charges.mismatch)
    return true
  const share = charges.payments.find(payment => payment.id === charge.payment_id)?.share
  const originalTotal = charge.change_uuid || share ? charge.amount : charge.total_amount
  if (!matchesOriginalOrderIntent(intent, { transaction_id: intentId, amount: charge.amount, currency: charge.payment_currency, share },
    { ...charge, total_amount: originalTotal }, charge.change_uuid ?? undefined)
    || intent.status !== 'succeeded' || intent.amount_received !== charge.amount)
    return true

  const refunds = await provider.refunds(intentId)
  const failure = refunds.find(refund => refund.id === event.id)
  if (!failure || failure.status !== 'failed')
    return false
  if (failure.payment_intent !== intentId || cancellationOf(failure) !== cancellationUuid
    || failure.amount !== event.amount || failure.currency !== event.currency)
    return true

  const successful = refunds.filter(refund => refund.status === 'succeeded')
  if (!refundsMatchCharge(successful, intent) || successful.some(refund => refund.payment_intent !== intentId))
    return false
  const refunded = successful.reduce((total, refund) => total + refund.amount, 0)
  if (refunded > charge.amount)
    return false
  if (refunded === charge.amount)
    return true

  const result = await db.transaction(async () => {
    const current = await db.selectFrom('delivery_cancellations').where('id', '=', charge.id)
      .select(['payment_state', 'updated_at']).executeTakeFirst()
    if (current?.payment_state !== charge.payment_state || current.updated_at !== charge.updated_at)
      return false

    const updatedAt = new Date().toISOString()
    if (charge.payment_id !== null) {
      await db.updateTable('payments').set({
        status: refunded ? 'partiallyRefunded' : 'succeeded', refund_amount: refunded, updated_at: updatedAt,
      }).where('id', '=', charge.payment_id).execute()
    }
    else if (charge.change_id !== null) {
      const change = await db.selectFrom('order_adjustments').where('id', '=', charge.change_id).select('payload').executeTakeFirstOrThrow()
      const payload = readPayload(change.payload)
      await db.updateTable('order_adjustments').set({
        payload: JSON.stringify({ ...payload, refund: { cents: refunded, cancellation: charge.id, needsReview: true } }) as never,
      }).where('id', '=', charge.change_id).execute()
    }
    await balanceOrderReversals(charge.order_id)
    if (charge.payment_state !== 'review') {
      await db.updateTable('delivery_cancellations').set({
        payment_state: 'review',
        review_reason: 'provider_refused',
        review_detail: `refund_failed: ${failure.failure_reason ?? 'unknown'}`.slice(0, 500),
        updated_at: updatedAt,
      }).where('id', '=', charge.id).execute()
    }
    return true
  }, sqliteWriteOptions())
  if (result)
    await publishTrackingChange(charge.order_id)
  return result
}

/** Re-enqueue a cancelled order in review when Stripe reports a matching refund succeeded. */
export async function recheckCancellationRefundFromWebhook(event: Stripe.Refund): Promise<boolean> {
  const cancellationUuid = cancellationOf(event)
  const intentId = typeof event.payment_intent === 'string' ? event.payment_intent : event.payment_intent?.id
  if (event.status !== 'succeeded' || !cancellationUuid || !intentId || !/^re_[a-z0-9]+$/i.test(event.id)
    || !Number.isSafeInteger(event.amount) || event.amount <= 0)
    return true

  const [charge] = await db.unsafe(`
    WITH cancelled_order AS (
      SELECT cancellation.id, cancellation.order_id, orders.currency
      FROM delivery_cancellations AS cancellation
      JOIN orders ON orders.id = cancellation.order_id
      WHERE cancellation.uuid = ? AND cancellation.payment_state = 'review'
        AND orders.status IN ('CANCELLED', 'REFUNDED')
    )
    SELECT cancelled_order.id, cancelled_order.order_id, cancelled_order.currency, payment.amount
    FROM cancelled_order
    JOIN payments AS payment ON payment.order_id = cancelled_order.order_id
      AND payment.transaction_id = ? AND payment.payment_provider = 'stripe'
    UNION ALL
    SELECT cancelled_order.id, cancelled_order.order_id, cancelled_order.currency, change.amount_cents AS amount
    FROM cancelled_order
    JOIN order_adjustments AS change ON change.order_id = cancelled_order.order_id
      AND change.payment_reference = ? AND change.status IN ('applied', 'paid')
    LIMIT 1
  `, [cancellationUuid, intentId, intentId]).execute() as Array<{
    id: number, order_id: number, currency: string, amount: number,
  }>
  if (!charge || event.currency !== charge.currency.toLowerCase() || event.amount > charge.amount)
    return true

  const blockingReview = await db.selectFrom('order_issues').where('order_id', '=', charge.order_id)
    .where('status', '=', 'refund_settlement_review').select('id').executeTakeFirst()
  if (blockingReview)
    return true

  await retryCancellationPayment(charge.id)
  return true
}

/**
 * Give back one charge of a cancelled order.
 *
 * `adjustment` names a change that was charged on its own after the order was
 * paid. Each charge is reconciled as what it is: the order's own payment never
 * carries a change's name, a change's charge always carries its own, and a
 * change's charge is the platform's alone, so it has no destination to check.
 */
async function reconcilePayment(
  payment: PaymentRow,
  order: CancellationOrder,
  provider: OrderRefundProvider,
  recheck: boolean,
  adjustment?: string,
): Promise<PaymentOutcome> {
  if (payment.payment_provider !== 'stripe' || !payment.transaction_id || payment.amount !== order.total_amount
    || payment.currency.toLowerCase() !== order.currency.toLowerCase())
    return { state: 'review' }

  const intent = await provider.intent(payment.transaction_id)
  if (!matchesOriginalOrderIntent(intent, payment, order, adjustment))
    return { state: 'review' }

  const saved = adjustment ? undefined : await orderConnectPayment(order.order_id)
  // The merchant's separate transfer is reversed once per order. Each
  // original diner payment is a platform charge with its own share metadata.
  if (payment.share && saved && (!('splitGroupId' in saved) || saved.splitGroupId !== payment.share.groupId))
    return { state: 'review' }
  const plan = payment.share ? undefined : saved
  const destination = plan && !isSeparateTransferPlan(plan) ? plan : undefined
  if (!connectIntentMatches(intent, plan) || (plan && (plan.uuid !== intent.metadata.tipamiConnectOrder
    || plan.cash_cents !== payment.amount || plan.currency !== intent.currency)))
    return { state: 'review' }

  if (intent.status === 'processing')
    return { state: 'pending' }

  if (intent.status !== 'succeeded') {
    if (intent.amount_received !== 0)
      return { state: 'review' }

    const cancelled = intent.status === 'canceled' ? intent : await provider.cancel(intent.id, order.uuid)
    return cancelled.status === 'canceled' && cancelled.amount_received === 0
      ? { state: 'resolved', refundedCents: 0 }
      : { state: 'pending' }
  }

  if (intent.amount_received !== payment.amount || !Number.isSafeInteger(payment.amount) || payment.amount < 1)
    return { state: 'review' }

  const connect = provider.connectFunds
  if (destination) {
    if (!connect)
      return { state: 'pending' }

    const funds = await verifyConnectFunds(destination, intent, connect)
    if (funds.state !== 'matched')
      return { state: funds.state === 'review' ? 'review' : 'pending' }
  }

  async function fullRefund(refunds: Refund[], reimbursedCents = 0): Promise<PaymentOutcome> {
    const plan = destination
    if (!plan || !connect)
      return { state: 'resolved', refundedCents: payment.amount }

    let funds = await verifyConnectFunds(plan, intent, connect)
    if (funds.state === 'review')
      return { state: 'review' }
    if (funds.state !== 'matched')
      return { state: 'pending' }

    const connectFullyReversed = (current: MatchedFunds) => current.reversed || (
      reimbursedCents > 0
      && current.chargeRefunded + reimbursedCents === plan.total_cents
      && current.transferReversed === current.transferAmount
      && current.feeRefunded === connectFee(plan)
    )

    const rounding = provider.connectRounding
    const remainingTransfer = funds.transferAmount - funds.transferReversed
    if (!connectFullyReversed(funds) && reimbursedCents === 0 && rounding && funds.transferCurrency !== plan.currency && remainingTransfer > 0
      && funds.chargeRefunded === plan.total_cents && funds.feeRefunded === connectFee(plan)) {
      if (funds.chargeId !== plan.stripe_charge_id || funds.transferId !== plan.stripe_transfer_id || funds.feeId !== plan.stripe_fee_id)
        return { state: 'review' }

      const support = await db.selectFrom('order_issues').where('order_id', '=', order.order_id)
        .where('status', '=', 'refunded').select('stripe_refund_id').execute()
      const recorded = new Set(support.map(issue => issue.stripe_refund_id))
      const successful = refunds.filter(refund => refund.status === 'succeeded')
      if (successful.some(refund => cancellationOf(refund) !== order.uuid && !recorded.has(refund.id)))
        return { state: 'review' }
      const linked = await verifyLinkedTransferReversals(funds, intent.id, plan.currency, successful, rounding.read)
      if (linked.status !== 'matched')
        return { state: linked.status === 'review' ? 'review' : 'pending' }

      // Per-refund FX rounding can leave a minor unit on the original transfer.
      // Reclaim only the residue explained by the provider's original conversion.
      const transferAmount = funds.transferAmount
      if (linked.total < funds.transferReversed)
        return { state: 'pending' }
      if (linked.total !== funds.transferReversed || remainingTransfer >= successful.length
        || successful.some((refund) => {
          const proportion = refund.amount * transferAmount / plan.total_cents
          const reversed = linked.checked.get(refund.id)?.amount ?? 0
          return reversed < Math.floor(proportion) || reversed > Math.ceil(proportion)
        }))
        return { state: 'review' }
      await rounding.reverse(funds.transferId, remainingTransfer, order.uuid)
      funds = await verifyConnectFunds(plan, intent, connect)
    }

    if (funds.state !== 'matched' || !connectFullyReversed(funds))
      return { state: funds.state === 'review' ? 'review' : 'pending' }
    return { state: 'resolved', refundedCents: payment.amount, funds: { ...funds, reversed: true } }
  }

  const refunds = [...await provider.refunds(intent.id)]
  if (!refundsMatchCharge(refunds, intent))
    return { state: 'review' }
  if (refunds.some(refund => refund.status === 'requires_action'))
    return { state: 'review' }
  if (refunds.some(refund => refund.status === 'pending' || !refund.status))
    return { state: 'pending' }

  const reimbursed = adjustment ? { totalCents: 0 } : await verifiedOrderReimbursements(order.order_id, intent, refunds)
  if (!reimbursed)
    return { state: 'review' }
  const refunded = refunds.filter(refund => refund.status === 'succeeded').reduce((sum, refund) => sum + refund.amount, 0)
  const remaining = intent.amount_received - refunded - reimbursed.totalCents
  if (remaining < 0)
    return { state: 'review' }
  if (remaining === 0)
    return await fullRefund(refunds, reimbursed.totalCents)
  if (refundRetryBlock(refunds))
    return { state: 'review', note: failedRefundNote(refunds) }

  // A recoverable failure can be attempted again after operations has reviewed it.
  // Its id gives the new request a stable key, including across worker retries.
  const failed = refunds
    .filter(refund => (refund.status === 'failed' || refund.status === 'canceled') && cancellationOf(refund) === order.uuid)
    .map(refund => refund.id)
    .sort()
  if (recheck && failed.length)
    return { state: 'review', note: failedRefundNote(refunds) }

  const refund = await provider.refund(intent, remaining, order.uuid, failed)
  if (refund.amount !== remaining || !refundsMatchCharge([...refunds, refund], intent))
    return { state: 'review' }
  if (refund.status === 'succeeded')
    return await fullRefund([...refunds, refund], reimbursed.totalCents)
  if (refund.status === 'pending')
    return { state: 'pending' }
  return { state: 'review', note: refund.status === 'failed' || refund.status === 'canceled' ? failedRefundNote([refund]) : undefined }
}

function readPayload(payload: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = typeof payload === 'string' ? JSON.parse(payload) : payload
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  }
  catch {
    return {}
  }
}

/** Whether a change's charge has already been given back. */
function refundOf(payload: string): boolean {
  const refund = readPayload(payload).refund
  return Boolean(refund) && !(typeof refund === 'object' && refund !== null && 'needsReview' in refund && refund.needsReview === true)
}

async function readCancellationOrder(cancellationId: number, state: 'pending' | 'review') {
  const [order] = await db.unsafe(`
    SELECT cancellation.id, cancellation.uuid, orders.id AS order_id, orders.uuid AS order_uuid,
      orders.currency, ${originalOrderCashCents} AS total_amount
    FROM delivery_cancellations AS cancellation
    JOIN orders ON orders.id = cancellation.order_id
    WHERE cancellation.id = ? AND cancellation.payment_state = ? AND orders.status IN ('CANCELLED', 'REFUNDED')
  `, [cancellationId, state]).execute() as CancellationOrder[]
  return order
}

async function cancellationCharges(orderId: number, total: number) {
  const payments = await db.selectFrom('payments').where('order_id', '=', orderId)
    .select(['id', 'transaction_id', 'payment_provider', 'amount', 'currency']).orderBy('id').execute() as PaymentRow[]
  const changes = await db.selectFrom('order_adjustments').where('order_id', '=', orderId)
    .where('status', 'in', ['applied', 'paid']).where('payment_reference', '!=', '')
    .select(['id', 'uuid', 'amount_cents', 'payment_reference', 'payload']).orderBy('id').execute() as ChargedChange[]
  // A split is refundable only when every original card maps to its own
  // diner and the complete set accounts for the order's original cash.
  const group = await db.selectFrom('orders')
    .join('group_orders', 'group_orders.id', '=', 'orders.group_order_id')
    .where('orders.id', '=', orderId).where('group_orders.payment_mode', '=', 'split')
    .select(['group_orders.id']).executeTakeFirst()
  if (!group)
    return { payments, changes, mismatch: false }
  const groupId = Number(group.id)
  const links = await groupPaymentLinks(orderId, groupId)
  const mismatch = payments.length === 0 || payments.length !== links.length
    || payments.reduce((sum, payment) => sum + payment.amount, 0) !== total
    || payments.some(payment => !links.some(link => link.id === payment.id))
  if (!mismatch) {
    for (const link of links)
      payments.find(payment => payment.id === link.id)!.share = { groupId, shareUuid: link.uuid }
  }
  return { payments, changes, mismatch }
}

export type CancellationRefundEvidence = { state: 'unavailable' | 'mismatch' } | {
  state: 'verified'
  merchantTransferUnconfirmed?: boolean
  currency: string
  capturedCents: number
  refundedCents: number
  reimbursedCents?: number
  pendingCents: number
  retryableCents: number
  cardUnavailable: boolean
  disputed: boolean
}

/** Read Stripe evidence on demand without changing payments, cancellations or the ledger. */
export async function readCancellationRefundEvidence(
  id: number,
  loadProvider: () => Promise<Pick<OrderRefundProvider, 'intent' | 'refunds'> | null> = () => stripeRefundProvider({ timeout: 5_000, maxNetworkRetries: 0 }),
): Promise<CancellationRefundEvidence | null> {
  const order = await readCancellationOrder(id, 'review')
  if (!order)
    return null

  const { payments, changes, mismatch } = await cancellationCharges(order.order_id, order.total_amount)
  if (mismatch)
    return { state: 'mismatch' }
  const charges = [
    ...payments.map(payment => ({ payment, total: payment.share ? payment.amount : order.total_amount, change: undefined })),
    ...changes.map(change => ({
      payment: { id: change.id, transaction_id: change.payment_reference, payment_provider: 'stripe', amount: change.amount_cents, currency: order.currency },
      total: change.amount_cents,
      change: change.uuid,
    })),
  ]
  // Card refunds and the merchant transfer settle independently. A recorded
  // attempt without an ID cannot establish whether Stripe sent the funds.
  const plan = await orderConnectPayment(order.order_id)
  const unconfirmed = plan && isSeparateTransferPlan(plan) && plan.transfer_started_at
    && !plan.stripe_transfer_id && !plan.reversed_at
  const result = {
    ...(unconfirmed ? { merchantTransferUnconfirmed: true } : {}),
    state: 'verified' as const, currency: order.currency.toLowerCase(), capturedCents: 0, refundedCents: 0, pendingCents: 0, retryableCents: 0,
    cardUnavailable: false, disputed: false,
  }
  let totalReimbursedCents = 0
  if (!charges.length)
    return result
  const provider = await loadProvider().catch((error) => {
    reportProviderFailure('Could not load the Stripe client to read cancellation refund evidence', error, { cancellationId: id, orderId: order.order_id })
    return null
  })
  if (!provider)
    return { state: 'unavailable' }

  const seen = new Set<string>()
  try {
    for (const { payment, total, change } of charges) {
      if (!payment.transaction_id || payment.payment_provider !== 'stripe' || seen.has(payment.transaction_id)
        || !Number.isSafeInteger(total) || total <= 0)
        return { state: 'mismatch' }
      seen.add(payment.transaction_id)
      const intent = await provider.intent(payment.transaction_id)
      if (!matchesOriginalOrderIntent(intent, payment, { ...order, total_amount: total }, change))
        return { state: 'mismatch' }
      if (intent.amount_received === 0)
        continue
      if (intent.status !== 'succeeded' || intent.amount_received !== total)
        return { state: 'mismatch' }
      const refunds = await provider.refunds(intent.id)
      if (!refundsMatchCharge(refunds, intent))
        return { state: 'mismatch' }
      const reimbursed = change ? { totalCents: 0 } : await verifiedOrderReimbursements(order.order_id, intent, refunds)
      if (!reimbursed)
        return { state: 'mismatch' }
      const refunded = refunds.filter(refund => refund.status === 'succeeded').reduce((sum, refund) => sum + refund.amount, 0)
      const pending = refunds.filter(refund => !refund.status || refund.status === 'pending' || refund.status === 'requires_action')
        .reduce((sum, refund) => sum + refund.amount, 0)
      if (refunded + pending + reimbursed.totalCents > total)
        return { state: 'mismatch' }
      const blocked = refunded + reimbursed.totalCents < total ? refundRetryBlock(refunds) : null
      result.cardUnavailable ||= blocked === 'card_unavailable'
      result.disputed ||= blocked === 'dispute'
      result.capturedCents += total
      result.refundedCents += refunded
      result.pendingCents += pending
      totalReimbursedCents += reimbursed.totalCents
      if (!blocked)
        result.retryableCents += total - refunded - pending - reimbursed.totalCents
    }
    const verified = totalReimbursedCents > 0 ? { ...result, reimbursedCents: totalReimbursedCents } : result
    return await readCancellationOrder(id, 'review') ? verified : null
  }
  catch (error) {
    reportProviderFailure('Could not read cancellation refund evidence from Stripe', error, { cancellationId: id, orderId: order.order_id })
    return { state: 'unavailable' }
  }
}

const recheckDelays = [15, 30, 60, 300, 900, 1800, 3600, 3600]

export async function reconcileOrderCancellation(
  cancellationId: number,
  attempt: number,
  loadProvider = stripeRefundProvider,
  loadReversals?: () => Promise<WalletReversalProvider | null>,
): Promise<void> {
  // Wallet grants were released by cancellation. Refund the order's own
  // cash here and reconcile each separately charged change below.
  const order = await readCancellationOrder(cancellationId, 'pending')
  if (!order)
    return

  const support = await db.selectFrom('order_issues').where('order_id', '=', order.order_id)
    .where('status', 'in', ['refund_processing', 'refund_uncertain', 'refund_settlement_review']).select('status').execute()
  if (support.length) {
    const delay = recheckDelays[attempt]
    if (delay !== undefined && support.every(issue => issue.status === 'refund_processing'))
      await enqueueCancellationPayment(cancellationId, attempt + 1, delay)
    else
      await db.updateTable('delivery_cancellations').set({ payment_state: 'review', review_reason: delay === undefined ? 'retries_exhausted' : 'records_mismatch', review_detail: null })
        .where('id', '=', cancellationId).where('payment_state', '=', 'pending').execute()
    return
  }

  const { payments, changes: chargedChanges, mismatch } = await cancellationCharges(order.order_id, order.total_amount)
  if (mismatch) {
    await db.updateTable('delivery_cancellations')
      .set({ payment_state: 'review', review_reason: 'records_mismatch', review_detail: null, updated_at: new Date().toISOString() })
      .where('id', '=', cancellationId).where('payment_state', '=', 'pending').execute()
    return
  }
  // Paid changes are owed back even when they were never applied to the order.
  const changes = chargedChanges.filter(change => !refundOf(change.payload))

  const outcomes: Array<{ paymentId: number, outcome: PaymentOutcome }> = []
  const changeOutcomes: Array<{ changeId: number, payload: string, outcome: PaymentOutcome }> = []
  const provider = payments.length || changes.length ? await loadProvider() : null
  const plan = await orderConnectPayment(order.order_id)
  let merchant: WalletCancellationOutcome = { state: 'none' }
  // The provider's last word, for the review queue if this ends there.
  let providerFailure: ProviderFailure | null = null
  const remember = (failure: ProviderFailure) => {
    if (failure.permanent || !providerFailure?.permanent)
      providerFailure = failure
    return failure
  }
  if (plan && isSeparateTransferPlan(plan)) {
    merchant = await reconcileWalletCancellation(plan, order.uuid, loadReversals)
      .catch((error) => {
        const failure = remember(reportProviderFailure('Merchant transfer reversal for a cancelled order failed', error, { cancellationId, orderId: order.order_id, attempt }))
        return { state: failure.permanent ? 'review' as const : 'pending' as const }
      })
  }
  for (const payment of payments) {
    let outcome: PaymentOutcome
    try {
      const charge = payment.share ? { ...order, total_amount: payment.amount } : order
      outcome = provider ? await reconcilePayment(payment, charge, provider, attempt > 0) : { state: 'review' }
    }
    catch (error) {
      const failure = remember(reportProviderFailure('Refunding a cancelled order payment failed', error, { cancellationId, orderId: order.order_id, paymentId: payment.id, attempt }))
      outcome = { state: failure.permanent ? 'review' : 'pending' }
    }
    outcomes.push({ paymentId: payment.id, outcome })
  }

  for (const change of changes) {
    let outcome: PaymentOutcome
    try {
      outcome = provider
        ? await reconcilePayment(
            { id: change.id, transaction_id: change.payment_reference, payment_provider: 'stripe', amount: change.amount_cents, currency: order.currency },
            { ...order, total_amount: change.amount_cents },
            provider,
            attempt > 0,
            change.uuid,
          )
        : { state: 'review' }
    }
    catch (error) {
      const failure = remember(reportProviderFailure('Refunding a cancelled order change failed', error, { cancellationId, orderId: order.order_id, changeId: change.id, attempt }))
      outcome = { state: failure.permanent ? 'review' : 'pending' }
    }
    changeOutcomes.push({ changeId: change.id, payload: change.payload, outcome })
  }

  await db.transaction(async () => {
    const current = await db.selectFrom('delivery_cancellations').where('id', '=', cancellationId)
      .select('payment_state').executeTakeFirst()
    if (current?.payment_state !== 'pending')
      return

    if (merchant.state === 'reversed' && (!plan || !await recordWalletCancellation(plan, merchant.transferId)))
      merchant = { state: 'review' }

    for (const result of outcomes) {
      const { paymentId, outcome } = result
      if (outcome.state === 'resolved') {
        if (outcome.funds) {
          const plan = await orderConnectPayment(order.order_id)
          if (!plan || !await recordConnectFunds(plan, outcome.funds)) {
            result.outcome = { state: 'review' }
            continue
          }
        }
        await db.updateTable('payments').set({
          status: outcome.refundedCents ? 'refunded' : 'failed',
          refund_amount: outcome.refundedCents,
          updated_at: new Date().toISOString(),
        }).where('id', '=', paymentId).execute()
      }
    }

    // The change stays applied: it is still part of what the order came to.
    // What is recorded is that its charge has gone back, so it is not asked for twice.
    for (const { changeId, payload, outcome } of changeOutcomes) {
      if (outcome.state === 'resolved') {
        await db.updateTable('order_adjustments')
          .set({ payload: JSON.stringify({ ...readPayload(payload), refund: { cents: outcome.refundedCents, cancellation: cancellationId } }) } as never)
          .where('id', '=', changeId).execute()
      }
    }

    await balanceOrderReversals(order.order_id)

    const recorded = await db.selectFrom('payments').where('order_id', '=', order.order_id).select('id').execute()
    if (recorded.some(row => !outcomes.some(result => result.paymentId === row.id))) {
      await enqueueCancellationPayment(cancellationId)
      return
    }

    const every = [...outcomes, ...changeOutcomes]
    const waiting = merchant.state === 'pending' || every.some(row => row.outcome.state === 'pending')
    const delay = recheckDelays[attempt]
    if (waiting && delay !== undefined) {
      await enqueueCancellationPayment(cancellationId, attempt + 1, delay)
      return
    }

    const review = waiting || merchant.state === 'review' || every.some(row => row.outcome.state === 'review')
    const refunded = merchant.state === 'reversed' || every.some(row => row.outcome.state === 'resolved' && row.outcome.refundedCents > 0)
    // A refusal Stripe sent back outranks a refund it failed, which outranks
    // Tipami's own reading of the records.
    const refused = providerFailure as ProviderFailure | null
    const failedRefund = every.map(row => row.outcome.state === 'review' ? row.outcome.note : undefined).find(Boolean)
    const checked = merchant.state === 'review' || every.some(row => row.outcome.state === 'review')
    const note = !review
      ? null
      : refused?.permanent || !failedRefund
        ? paymentReviewNote(refused, !provider && (payments.length || changes.length) ? 'provider_unavailable' : checked ? 'records_mismatch' : 'retries_exhausted')
        : failedRefund
    await db.updateTable('delivery_cancellations')
      .set({
        payment_state: review ? 'review' : refunded ? 'refunded' : 'none',
        review_reason: note?.reason ?? null,
        review_detail: note?.detail ?? null,
        updated_at: new Date().toISOString(),
      })
      .where('id', '=', cancellationId).execute()
  }, sqliteWriteOptions())
}
