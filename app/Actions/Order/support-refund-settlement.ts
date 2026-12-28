import type { Stripe } from '@stacksjs/payments'
import type { FailedDestinationRefundSettlement, SupportConnectProvider } from '../Payment/connect-support-refund'
import type { WalletReversalProvider } from '../Payment/wallet-transfer-provider'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { schema } from '@stacksjs/validation'
import { reconcileRefundedRewards } from '../Loyalty/refunded-rewards'
import { paymentNotice } from '../Payment/checkout'
import { verifyFailedDestinationRefundSettlement } from '../Payment/connect-support-refund'
import { isDestinationChargePlan, isWalletTransferPlan, orderConnectPayment, readStripeConnectFunds } from '../Payment/order-connect'
import { readWalletSupportSettlement } from '../Payment/wallet-support-refund'
import { stripeWalletTransfers } from '../Payment/wallet-transfer-provider'
import { supportRefundLedgerMatches } from './support-refund-ledger'
import { publishTrackingChange } from './tracking-stream'
import { isExpectedStripeMode } from '../Payment/stripe-mode'
import { reportProviderFailure } from '../Payment/provider-error'

type ProviderReference = string | { id: string } | null
type RefundBalance = Pick<Stripe.BalanceTransaction, 'amount' | 'currency' | 'exchange_rate' | 'fee' | 'id' | 'net' | 'source' | 'status' | 'type'>
  & Partial<Pick<Stripe.BalanceTransaction, 'available_on'>>
type RefundCharge = Pick<Stripe.Charge, 'id' | 'amount_captured' | 'currency' | 'disputed' | 'livemode' | 'metadata' | 'paid' | 'payment_intent'>
type RefundEvidence = Pick<Stripe.Refund, 'amount' | 'currency' | 'id' | 'metadata' | 'payment_intent' | 'status'> & {
  charge: string | RefundCharge | null
  balance_transaction: string | RefundBalance | null
  failure_balance_transaction?: string | RefundBalance | null
  failure_reason?: Stripe.Refund['failure_reason']
  transfer_reversal?: Stripe.Refund['transfer_reversal']
}

type ReadRefund = (id: string) => Promise<RefundEvidence | null>
const stripeReadOptions = { timeout: 5_000, maxNetworkRetries: 0 }

const stripeConnectProvider: SupportConnectProvider = {
  funds: id => readStripeConnectFunds(id, stripeReadOptions),
  async reversal(transferId, reversalId) {
    const { stripe } = await import('@stacksjs/payments')
    return await stripe.transfers.retrieveReversal(transferId, reversalId, {}, stripeReadOptions)
  },
}

export type ReimbursementMethod = 'wallet_credit' | 'external_transfer'

export interface OrderIssueReimbursementRecord {
  uuid: string
  method: ReimbursementMethod
  amountCents: number
  currency: string
  reference: string
  originalStripeRefundId: string
  note: string
  reimbursedAt: string
}

export interface OrderReimbursementRow {
  orderIssueId: number
  issueUuid: string
  originalStripeRefundId: string
  method: ReimbursementMethod
  amountCents: number
  currency: string
}

export interface ResolveSupportRefundInput {
  method?: unknown
  expectedAmountCents?: unknown
  reference?: unknown
  note?: unknown
}

export type ResolveSupportRefundFailureCode
  = | 'invalid_method'
    | 'invalid_amount'
    | 'missing_reference'
    | 'not_found'
    | 'amount_mismatch'
    | 'disputed'
    | 'settlement_not_available'
    | 'ledger_mismatch'
    | 'connect_unverified'
    | 'already_reimbursed'

export type ResolveSupportRefundResult
  = | { ok: true, reimbursement: OrderIssueReimbursementRecord }
    | { ok: false, status: 404 | 409 | 422, code: ResolveSupportRefundFailureCode, reason: string }

export interface SupportRefundSettlement {
  state: 'awaiting_return' | 'available' | 'disputed' | 'mismatch' | 'pending' | 'unavailable'
  cardCents: number
  walletCents: number
  ledger: 'verified' | 'mismatch'
  currency: string
  balance?: {
    amountCents: number
    feeCents: number
    netCents: number
    currency: string
    expectedAvailableAt?: string
  }
  connect?: (FailedDestinationRefundSettlement & { merchantDebit?: never }) | {
    state: 'verified'
    transferReversal: { cents: number, currency: string }
    merchantDebit: { cents: number, currency: string }
    chargeFeeRefunded?: never
  }
}

async function readStripeRefund(id: string): Promise<RefundEvidence | null> {
  if (!paymentNotice().configured)
    return null
  const { stripe } = await import('@stacksjs/payments')
  return await stripe.refunds.retrieve(id, {
    expand: ['charge', 'balance_transaction', 'failure_balance_transaction'],
  }, stripeReadOptions)
}

function reference(value: ProviderReference): string | undefined {
  return typeof value === 'string' ? value : value?.id
}

function matchesBalance(row: RefundBalance, refund: RefundEvidence, direction: 1 | -1, original?: RefundBalance): boolean {
  // Stripe can omit the exchange rate when it reverses the original converted debit in full.
  const originalRate = original && original.currency === row.currency && row.amount === -original.amount ? original.exchange_rate : null
  const rate = row.currency === refund.currency ? 1 : row.exchange_rate ?? originalRate
  return reference(row.source) === refund.id && ['usd', 'eur'].includes(row.currency)
    && typeof rate === 'number' && Number.isFinite(rate) && rate > 0
    && Number.isSafeInteger(row.amount) && Number.isSafeInteger(row.net) && Number.isSafeInteger(row.fee)
    && row.amount * direction === Math.round(refund.amount * rate) && row.net === row.amount - row.fee
}

export async function readSupportRefundSettlement(
  id: number,
  readRefund: ReadRefund = readStripeRefund,
  connectProvider = stripeConnectProvider,
  loadWalletProvider: () => Promise<Omit<WalletReversalProvider, 'reverse'> | null> = stripeWalletTransfers,
): Promise<SupportRefundSettlement | null> {
  const [issue] = await db.unsafe(`
    SELECT issue.uuid, issue.order_id, issue.stripe_refund_id, issue.approved_cents, issue.tax_refund_cents, issue.fault_party,
      orders.uuid AS order_uuid, orders.currency, orders.business_id,
      COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
        WHERE restoration.order_issue_id = issue.id), 0) AS wallet_cents
    FROM order_issues AS issue
    JOIN orders ON orders.id = issue.order_id
    WHERE issue.id = ? AND issue.status = 'refund_settlement_review' AND issue.resolution_type = 'refund'
  `, [id]).execute() as Array<{
    uuid: string, order_id: number, stripe_refund_id: string | null, approved_cents: number, order_uuid: string,
    tax_refund_cents: number, fault_party: string, business_id: number, currency: string, wallet_cents: number,
  }>
  if (!issue?.stripe_refund_id)
    return null

  const currency = issue.currency.toLowerCase()
  const cardCents = issue.approved_cents - issue.wallet_cents
  const ledger = await supportRefundLedgerMatches(issue, { business_id: issue.business_id, currency }, issue.wallet_cents)
  const summary = { cardCents, walletCents: issue.wallet_cents, currency, ledger: ledger ? 'verified' as const : 'mismatch' as const }
  const refund = await readRefund(issue.stripe_refund_id).catch((error) => {
    reportProviderFailure('Could not read a failed support refund from Stripe', error, { orderIssueId: id, orderId: issue.order_id, refundId: issue.stripe_refund_id })
    return null
  })
  if (!refund)
    return { ...summary, state: 'unavailable' }

  const intent = reference(refund.payment_intent)
  const charge = refund.charge
  if (refund.id !== issue.stripe_refund_id || refund.status !== 'failed' || refund.amount !== cardCents
    || refund.currency !== currency || refund.metadata?.tipamiOrderIssue !== issue.uuid
    || !intent || !Number.isSafeInteger(cardCents) || cardCents < 1
    || !charge || typeof charge === 'string' || !isExpectedStripeMode(charge) || charge.paid !== true
    || reference(charge.payment_intent) !== intent
    || charge.amount_captured < cardCents || charge.currency !== currency || charge.metadata.orderAdjustment
    || charge.metadata.orderId !== String(issue.order_id) || charge.metadata.orderUuid !== issue.order_uuid)
    return { ...summary, state: 'mismatch' }

  const payment = await db.selectFrom('payments').where('order_id', '=', issue.order_id)
    .where('payment_provider', '=', 'stripe').where('transaction_id', '=', intent)
    .select(['amount', 'currency']).executeTakeFirst()
  if (!payment || charge.amount_captured !== payment.amount || payment.currency.toLowerCase() !== currency)
    return { ...summary, state: 'mismatch' }

  const disputed = charge.disputed || refund.failure_reason === 'charge_for_pending_refund_disputed'
  const returned = refund.failure_balance_transaction
  if (!returned)
    return { ...summary, state: disputed ? 'disputed' : 'awaiting_return' }

  const original = refund.balance_transaction
  if (typeof returned === 'string' || !original || typeof original === 'string' || original.id === returned.id
    || original.type !== 'refund' || returned.type !== 'refund_failure'
    || !matchesBalance(original, refund, -1) || !matchesBalance(returned, refund, 1, original) || returned.net <= 0
    || !['available', 'pending'].includes(returned.status))
    return { ...summary, state: 'mismatch' }

  const plan = await orderConnectPayment(issue.order_id)
  let connect: SupportRefundSettlement['connect']
  if (plan) {
    if (isDestinationChargePlan(plan)) {
      connect = await verifyFailedDestinationRefundSettlement(plan, { ...refund, charge: charge.id }, connectProvider)
        .catch((error) => {
          reportProviderFailure('Could not verify the Connect side of a failed support refund', error, { orderIssueId: id, orderId: issue.order_id, refundId: refund.id })
          return { state: 'unavailable' as const }
        })
    }
    else if (isWalletTransferPlan(plan)) {
      connect = await readWalletSupportSettlement(plan, { id, uuid: issue.uuid, order_id: issue.order_id },
        { refundId: refund.id, walletCents: issue.wallet_cents }, loadWalletProvider)
        .catch((error) => {
          reportProviderFailure('Could not verify the merchant transfer side of a failed support refund', error, { orderIssueId: id, orderId: issue.order_id, refundId: refund.id })
          return { state: 'unavailable' as const }
        })
    }
  }
  const state = disputed ? 'disputed' : returned.status === 'available' ? 'available' : 'pending'
  const availability = new Date((returned.available_on ?? 0) * 1000)
  return {
    ...summary,
    state,
    ...(connect && { connect }),
    balance: {
      amountCents: returned.amount,
      feeCents: returned.fee,
      netCents: returned.net,
      currency: returned.currency,
      ...(state === 'pending' && availability.getTime() > 0 && { expectedAvailableAt: availability.toISOString() }),
    },
  }
}

export async function reimbursementsForOrder(orderId: number): Promise<OrderReimbursementRow[]> {
  const rows = await db.unsafe(`
    SELECT reimbursement.order_issue_id, issue.uuid AS issue_uuid, reimbursement.original_stripe_refund_id,
      reimbursement.method, reimbursement.amount_cents, reimbursement.currency
    FROM order_issue_reimbursements AS reimbursement
    JOIN order_issues AS issue ON issue.id = reimbursement.order_issue_id
    WHERE reimbursement.order_id = ? AND issue.order_id = ? AND issue.status = 'refund_reimbursed'
    ORDER BY reimbursement.id ASC
  `, [orderId, orderId]).execute() as Array<{
    order_issue_id: number
    issue_uuid: string
    original_stripe_refund_id: string
    method: string
    amount_cents: number
    currency: string
  }>
  return rows.map(row => ({
    orderIssueId: Number(row.order_issue_id),
    issueUuid: String(row.issue_uuid),
    originalStripeRefundId: String(row.original_stripe_refund_id),
    method: row.method === 'external_transfer' ? 'external_transfer' : 'wallet_credit',
    amountCents: Number(row.amount_cents),
    currency: String(row.currency).toLowerCase(),
  }))
}

/**
 * Record a verified buyer reimbursement for a failed support card refund and clear
 * settlement review only after Stripe's returned balance, original support ledger,
 * and any Stripe Connect reversals all verify cleanly.
 */
export async function resolveSupportRefundSettlement(
  id: number,
  operatorUserId: number,
  input: ResolveSupportRefundInput,
  readRefund: ReadRefund = readStripeRefund,
  connectProvider = stripeConnectProvider,
  loadWalletProvider: () => Promise<Omit<WalletReversalProvider, 'reverse'> | null> = stripeWalletTransfers,
): Promise<ResolveSupportRefundResult> {
  const idsCheck = await validateActionPayload({ id, operatorUserId }, { id: 'positive-id', operatorUserId: 'positive-id' })
  if (!idsCheck.valid)
    return { ok: false, status: 404, code: 'not_found', reason: 'Support refund settlement review not found.' }

  const method = input.method
  if (method !== 'wallet_credit' && method !== 'external_transfer')
    return { ok: false, status: 422, code: 'invalid_method', reason: 'Choose a valid reimbursement method.' }

  const hasExpectedAmount = input.expectedAmountCents !== undefined && input.expectedAmountCents !== null
  const fieldsCheck = await validateActionPayload(
    {
      ...(method === 'external_transfer' && { reference: typeof input.reference === 'string' ? input.reference.trim().slice(0, 120) : '' }),
      ...(hasExpectedAmount && { expectedAmountCents: Number(input.expectedAmountCents) }),
    },
    {
      reference: { rule: schema.string(), validator: 'trimmed-text:3,120' },
      expectedAmountCents: { rule: schema.number(), validator: 'minor-units:positive' },
    },
  )
  if (!fieldsCheck.valid) {
    if (fieldsCheck.errors.reference)
      return { ok: false, status: 422, code: 'missing_reference', reason: 'Enter the external reimbursement reference.' }
    return { ok: false, status: 422, code: 'invalid_amount', reason: 'Confirm the exact reimbursement amount.' }
  }

  const reference = method === 'external_transfer'
    ? String(fieldsCheck.validated.reference)
    : (typeof input.reference === 'string' ? input.reference.trim().slice(0, 120) : '')
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : ''
  const expectedAmount = hasExpectedAmount ? Number(fieldsCheck.validated.expectedAmountCents) : null

  const settlement = await readSupportRefundSettlement(id, readRefund, connectProvider, loadWalletProvider)
  if (!settlement)
    return { ok: false, status: 404, code: 'not_found', reason: 'This support refund is no longer under settlement review.' }

  if (expectedAmount !== null && expectedAmount !== settlement.cardCents)
    return { ok: false, status: 422, code: 'amount_mismatch', reason: 'The reimbursement amount must match the failed card refund.' }
  if (settlement.state === 'disputed')
    return { ok: false, status: 409, code: 'disputed', reason: 'This charge is disputed and cannot be cleared for reimbursement.' }
  if (settlement.state !== 'available')
    return { ok: false, status: 409, code: 'settlement_not_available', reason: 'Wait until Stripe confirms the returned funds are available before clearing review.' }
  if (settlement.ledger !== 'verified')
    return { ok: false, status: 409, code: 'ledger_mismatch', reason: 'The original support refund ledger must match before clearing review.' }
  if (settlement.connect && settlement.connect.state !== 'verified')
    return { ok: false, status: 409, code: 'connect_unverified', reason: 'Verify the Stripe Connect transfer and fee reversals before clearing review.' }

  const saved = await db.transaction(async (): Promise<ResolveSupportRefundResult & { orderId?: number }> => {
    const [issue] = await db.unsafe(`
      SELECT issue.id, issue.uuid, issue.order_id, issue.customer_id, issue.stripe_refund_id,
        issue.approved_cents, issue.tax_refund_cents, issue.fault_party,
        orders.business_id, orders.currency,
        COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
          WHERE restoration.order_issue_id = issue.id), 0) AS wallet_cents
      FROM order_issues AS issue
      JOIN orders ON orders.id = issue.order_id
      WHERE issue.id = ? AND issue.status = 'refund_settlement_review' AND issue.resolution_type = 'refund'
      LIMIT 1
    `, [id]).execute() as Array<{
      id: number
      uuid: string
      order_id: number
      customer_id: number
      stripe_refund_id: string | null
      approved_cents: number
      tax_refund_cents: number
      fault_party: string
      business_id: number
      currency: string
      wallet_cents: number
    }>
    if (!issue?.stripe_refund_id)
      return { ok: false, status: 404, code: 'not_found', reason: 'This support refund is no longer under settlement review.' }

    const currency = issue.currency.toLowerCase()
    const walletCents = Number(issue.wallet_cents)
    const cardCents = Number(issue.approved_cents) - walletCents
    if (cardCents !== settlement.cardCents || walletCents !== settlement.walletCents || currency !== settlement.currency
      || !await supportRefundLedgerMatches(issue, { business_id: issue.business_id, currency }, walletCents))
      return { ok: false, status: 409, code: 'ledger_mismatch', reason: 'The support refund details changed before settlement could be cleared.' }

    const existing = await db.selectFrom('order_issue_reimbursements')
      .where('order_issue_id', '=', id).select('id').executeTakeFirst()
    if (existing)
      return { ok: false, status: 409, code: 'already_reimbursed', reason: 'A reimbursement has already been recorded for this failed refund.' }

    const reimbursementUuid = crypto.randomUUID()
    const reimbursedAt = new Date().toISOString()
    let storeCreditId: number | null = null
    let finalReference = reference

    if (method === 'wallet_credit') {
      const creditUuid = crypto.randomUUID()
      const credit = await db.insertInto('store_credits').values({
        uuid: creditUuid,
        customer_id: issue.customer_id,
        business_id: null,
        amount_cents: cardCents,
        currency,
        reason: `Order #${issue.order_id} failed card refund reimbursement`,
        order_id: issue.order_id,
      } as never).returning('id').executeTakeFirstOrThrow()
      storeCreditId = Number(credit.id)
      finalReference = creditUuid

      await db.insertInto('ledger_entries').values({
        uuid: crypto.randomUUID(),
        order_id: issue.order_id,
        party_type: 'platform',
        party_id: 0,
        kind: 'refund',
        amount_cents: cardCents,
        currency,
        description: 'Failed card refund reimbursed as wallet credit',
        external_reference: `support-reimbursement:${reimbursementUuid}:wallet`,
      }).execute()
    }

    await db.insertInto('order_issue_reimbursements').values({
      uuid: reimbursementUuid,
      order_issue_id: issue.id,
      order_id: issue.order_id,
      customer_id: issue.customer_id,
      original_stripe_refund_id: issue.stripe_refund_id,
      method,
      amount_cents: cardCents,
      currency,
      reference: finalReference,
      store_credit_id: storeCreditId,
      operator_user_id: operatorUserId,
      note,
      reimbursed_at: reimbursedAt,
      created_at: reimbursedAt,
      updated_at: reimbursedAt,
    } as never).execute()

    await db.updateTable('order_issues').set({
      status: 'refund_reimbursed',
      resolved_at: reimbursedAt,
      updated_at: reimbursedAt,
    }).where('id', '=', issue.id).where('status', '=', 'refund_settlement_review').execute()
    await reconcileRefundedRewards(issue.order_id)

    return {
      ok: true,
      orderId: issue.order_id,
      reimbursement: {
        uuid: reimbursementUuid,
        method,
        amountCents: cardCents,
        currency,
        reference: finalReference,
        originalStripeRefundId: issue.stripe_refund_id,
        note,
        reimbursedAt,
      },
    }
  }, sqliteWriteOptions())

  if (!saved.ok)
    return saved
  if (saved.orderId)
    await publishTrackingChange(saved.orderId)
  return { ok: true, reimbursement: saved.reimbursement }
}
