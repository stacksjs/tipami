import type { OrderConnectPayment } from './order-connect'
import type { TransferFunding, WalletTransfer, WalletTransferProvider } from './wallet-transfer-provider'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { groupPaymentLinks } from '../Order/group-settlement'
import { orderWalletCents } from '../Loyalty/wallet-credit'
import { ledgerDescription } from '../Money/entry-description'
import { isSeparateTransferPlan, orderConnectPayment, merchantTransferGroup } from './order-connect'
import type { ConnectTransferState, ExpectedConnectTransfer } from './connect-transfer'
import { attemptIsDead, confirmConnectTransfer, connectTransferMatches, insufficientTransferBalance, replaySeconds } from './connect-transfer'
import { readConnectRecipient, stripeWalletTransfers } from './wallet-transfer-provider'
import type { PaymentReviewReason, ProviderFailure } from './provider-error'
import { PAYMENT_REVIEW_REASONS, PaymentInconsistencyError, paymentReviewNote, reportProviderFailure } from './provider-error'

export { walletTransferObjectId } from './wallet-transfer-provider'

export type WalletTransferState = ConnectTransferState
type ActivePlan = OrderConnectPayment & { uuid: string, wallet_credit_cents: number, cash_cents: number }
/** Why an operator rechecked a transfer: Stripe refused it, or never confirmed it. */
export type Renewal = 'refused' | 'lapsed'
const retryDelays = [15, 60, 120, 300, 900, 1800, 3600]

async function enqueueTransfer(orderId: number, attempt: number, delay: number, renew?: Renewal): Promise<void> {
  await storeJob('ReconcileWalletTransfer', {
    queue: 'merchant-transfers', payload: { orderId, attempt, renew }, delay, maxTries: 5, backoff: [5, 15, 60, 300],
  })
}

/** Called inside the same transaction that confirms the buyer's tender. */
export async function queueWalletTransfer(plan: OrderConnectPayment): Promise<void> {
  const queued = await db.updateTable('order_connect_payments').set({ transfer_state: 'awaiting_confirmation' }).where('id', '=', plan.id)
    .where('transfer_state', 'is', null).where('stripe_transfer_id', 'is', null)
    .returning('id').executeTakeFirst()
  if (queued)
    await enqueueTransfer(plan.order_id, 0, 0)
}

export function walletTransferFunding(plan: OrderConnectPayment): TransferFunding | null {
  if (!plan.transfer_started_at) return null
  const { transfer_funding_currency: currency, transfer_funding_cents: cents, transfer_fx_quote_id: fxQuote, transfer_fx_expires_at: fxExpiresAt } = plan
  if (!currency || typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents < 1
    || (currency === plan.currency ? fxQuote !== null || fxExpiresAt !== null || cents !== plan.merchant_cents
      : currency !== 'usd' || plan.currency !== 'eur' || !fxQuote || !fxExpiresAt))
    throw new PaymentInconsistencyError('The stored Stripe transfer attempt is inconsistent.')
  return { currency, cents, fxQuote, fxExpiresAt }
}

async function paidTransferOrder(plan: ActivePlan): Promise<number | null> {
  const order = await db.selectFrom('orders').where('id', '=', plan.order_id)
    .select(['business_id', 'currency', 'status', 'checkout_wallet_cents']).executeTakeFirst()
  if (!order?.business_id || ['CANCELLED', 'REFUNDED'].includes(String(order.status))
    || String(order.currency).toLowerCase() !== plan.currency || order.checkout_wallet_cents !== plan.wallet_credit_cents
    || await orderWalletCents(plan.order_id, true) !== plan.wallet_credit_cents)
    return null

  if ('splitGroupId' in plan) {
    const links = await groupPaymentLinks(plan.order_id, plan.splitGroupId)
    const cards = await db.selectFrom('payments').where('order_id', '=', plan.order_id)
      .select(['id', 'status', 'amount', 'currency', 'transaction_id', 'refund_amount']).execute()
    if (!links.length || cards.length !== links.length || new Set(cards.map(card => card.transaction_id)).size !== cards.length
      || cards.some(card => !links.some(link => link.id === card.id) || card.status !== 'succeeded'
        || card.currency !== plan.currency || Number(card.refund_amount ?? 0) !== 0)
      || cards.reduce((total, card) => total + Number(card.amount), 0) !== plan.cash_cents)
      return null
    return order.business_id
  }

  const payment = await db.selectFrom('payments').where('order_id', '=', plan.order_id)
    .select(['amount', 'currency', 'payment_provider', 'status', 'transaction_id']).limit(2).execute()
  if (plan.cash_cents === 0)
    return payment.length === 0 ? order.business_id : null
  const [cash] = payment
  return payment.length === 1 && cash?.payment_provider === 'stripe' && /^pi_[a-z0-9]+$/i.test(cash.transaction_id ?? '')
    && ['succeeded', 'completed'].includes(String(cash.status)) && Number(cash.amount) === plan.cash_cents
    && String(cash.currency).toLowerCase() === plan.currency ? order.business_id : null
}

function samePlan(current: OrderConnectPayment | undefined, saved: ActivePlan): current is ActivePlan {
  return Boolean(current && current.uuid === saved.uuid && merchantTransferGroup(current) === merchantTransferGroup(saved) && current.currency === saved.currency && current.cash_cents === saved.cash_cents
    && current.wallet_credit_cents === saved.wallet_credit_cents && current.merchant_cents === saved.merchant_cents
    && current.stripe_account_id === saved.stripe_account_id && current.business_connect_account_id === saved.business_connect_account_id)
}

async function startAttempt(plan: ActivePlan, funding: TransferFunding, now: number): Promise<OrderConnectPayment | null> {
  return await db.transaction(async () => {
    const current = await orderConnectPayment(plan.order_id)
    if (!samePlan(current, plan) || current.stripe_transfer_id || !await paidTransferOrder(current))
      return null
    if (current.transfer_started_at)
      return current
    await db.updateTable('order_connect_payments').set({
      transfer_funding_currency: funding.currency, transfer_funding_cents: funding.cents,
      transfer_fx_quote_id: funding.fxQuote, transfer_fx_expires_at: funding.fxExpiresAt,
      transfer_started_at: now, transfer_state: 'awaiting_confirmation',
    }).where('id', '=', current.id).execute()
    return await orderConnectPayment(plan.order_id) ?? null
  }, sqliteWriteOptions())
}

function walletDestination(plan: OrderConnectPayment): ExpectedConnectTransfer['destination'] {
  return { account: plan.stripe_account_id, currency: plan.currency, cents: plan.merchant_cents }
}

/** What a merchant's wallet-order transfer must be: see `confirmConnectTransfer`. */
function expectedWalletTransfer(plan: OrderConnectPayment, group: string, funding: TransferFunding): ExpectedConnectTransfer {
  return { group, metadata: { key: 'tipamiConnectOrder', value: String(plan.uuid) }, destination: walletDestination(plan), funding }
}

export function walletTransferMatches(transfer: WalletTransfer, plan: OrderConnectPayment, group: string, funding: TransferFunding): boolean {
  return Boolean(plan.uuid) && connectTransferMatches(transfer, expectedWalletTransfer(plan, group, funding))
}

export async function verifyWalletRecipient(transfer: WalletTransfer, plan: OrderConnectPayment, funding: TransferFunding, provider: Pick<WalletTransferProvider, 'recipientPayment'>) {
  return (await readWalletRecipient(transfer, plan, funding, provider)).state
}

export async function readWalletRecipient(transfer: WalletTransfer, plan: OrderConnectPayment, funding: TransferFunding, provider: Pick<WalletTransferProvider, 'recipientPayment'>) {
  return await readConnectRecipient(transfer, walletDestination(plan), funding, provider)
}

async function confirmTransfer(transfer: WalletTransfer, plan: ActivePlan, group: string, funding: TransferFunding, provider: WalletTransferProvider): Promise<WalletTransferState> {
  return await confirmConnectTransfer(transfer, expectedWalletTransfer(plan, group, funding), provider, () => db.transaction(async (): Promise<WalletTransferState> => {
    const current = await orderConnectPayment(plan.order_id)
    if (!samePlan(current, plan))
      return 'review'
    if (current.stripe_transfer_id)
      return current.stripe_transfer_id === transfer.id ? 'settled' : 'review'
    const businessId = await paidTransferOrder(current)
    if (!businessId)
      return 'review'

    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(), order_id: current.order_id, party_type: 'business', party_id: businessId,
      kind: 'payout', amount_cents: -current.merchant_cents, currency: current.currency,
      ...ledgerDescription('stripe_merchant_transfer'), external_reference: transfer.id,
    }).execute()
    await db.updateTable('order_connect_payments').set({
      stripe_transfer_id: transfer.id, transfer_state: 'settled',
    }).where('id', '=', current.id).execute()
    return 'settled'
  }, sqliteWriteOptions()))
}

/** Forget an attempt that provably never became a transfer, so the next one starts under a new idempotency key. */
async function renewAttempt(plan: OrderConnectPayment, now: number, renewal: Renewal): Promise<OrderConnectPayment> {
  if (!plan.transfer_started_at
    || !attemptIsDead({ startedAt: plan.transfer_started_at, fxExpiresAt: plan.transfer_fx_expires_at ?? null, refused: renewal === 'refused' }, now))
    return plan
  await db.updateTable('order_connect_payments').set({
    transfer_attempt: plan.transfer_attempt + 1, transfer_started_at: null, transfer_funding_currency: null, transfer_funding_cents: null,
    transfer_fx_quote_id: null, transfer_fx_expires_at: null,
  }).where('id', '=', plan.id).where('stripe_transfer_id', 'is', null).where('transfer_attempt', '=', plan.transfer_attempt).execute()
  return await orderConnectPayment(plan.order_id) ?? plan
}

/** `renew` is an operator rechecking a transfer in review: see `attemptIsDead`. */
async function attemptTransfer(
  plan: ActivePlan,
  provider: WalletTransferProvider,
  now: () => number,
  renew: Renewal | undefined,
  onCreateError?: () => void,
): Promise<WalletTransferState> {
  const group = merchantTransferGroup(plan)
  const previous = await provider.list(group)
  let latest = await orderConnectPayment(plan.order_id)
  if (latest && renew && !latest.stripe_transfer_id && !previous.has_more && !previous.data.length)
    latest = await renewAttempt(latest, now(), renew)
  if (!samePlan(latest, plan))
    return 'review'
  if (latest.stripe_transfer_id)
    return 'settled'
  let funding = walletTransferFunding(latest)
  if (previous.has_more || previous.data.length > 1)
    return 'review'
  if (previous.data[0])
    return funding ? await confirmTransfer(previous.data[0], plan, group, funding, provider) : 'review'

  const businessId = await paidTransferOrder(plan)
  if (!businessId || !await provider.destinationReady(businessId, plan.business_connect_account_id, plan.stripe_account_id))
    return 'review'

  let started = latest.transfer_started_at
  let attempt = latest.transfer_attempt
  // Once persisted, cancellation must assume Stripe may have received the request.
  // Check the balance first so an unsent quote can be replaced on the next run.
  const candidate = funding ?? await provider.funding(plan.stripe_account_id, plan.currency, plan.merchant_cents)
  if (!candidate || await provider.available(candidate.currency) < candidate.cents)
    return 'awaiting_balance'
  if (!funding) {
    const current = await startAttempt(plan, candidate, now())
    if (!current)
      return 'review'
    funding = walletTransferFunding(current)
    started = current.transfer_started_at
    attempt = current.transfer_attempt
  }
  if (!funding || !started)
    return 'review'
  // Another worker may have committed different funding while we checked ours.
  if ((funding.currency !== candidate.currency || funding.cents !== candidate.cents)
    && await provider.available(funding.currency) < funding.cents)
    return 'awaiting_balance'
  const sendAt = now()
  if (sendAt < started || sendAt - started >= replaySeconds || (funding.fxExpiresAt !== null && funding.fxExpiresAt - sendAt <= 15))
    return 'review'
  if (!await paidTransferOrder(plan))
    return 'review'

  let transfer: WalletTransfer
  try {
    transfer = await provider.create(plan.stripe_account_id, group, plan.uuid, funding, attempt)
  }
  catch (error) {
    // The balance can change between the last read and Stripe's decision.
    if (insufficientTransferBalance(error))
      return 'awaiting_balance'
    onCreateError?.()
    throw error
  }
  return await confirmTransfer(transfer, plan, group, funding, provider)
}

// Once an attempt starts, even a closed order needs Stripe reconciliation.
async function closedBeforeDispatch(plan: OrderConnectPayment): Promise<boolean> {
  if (plan.transfer_started_at !== null || plan.stripe_transfer_id !== null)
    return false
  const closed = await db.selectFrom('orders').where('id', '=', plan.order_id)
    .where('status', 'in', ['CANCELLED', 'REFUNDED']).select('id').executeTakeFirst()
  return Boolean(closed)
}

export async function reconcileWalletTransfer(
  orderId: number,
  loadProvider: () => Promise<WalletTransferProvider | null> = stripeWalletTransfers,
  now = () => Math.floor(Date.now() / 1000),
  renew?: Renewal,
): Promise<WalletTransferState | null> {
  const plan = await orderConnectPayment(orderId)
  if (!plan?.uuid || !isSeparateTransferPlan(plan) || plan.wallet_credit_cents === null || plan.cash_cents === null)
    return null
  if (plan.stripe_transfer_id)
    return 'settled'
  if (await closedBeforeDispatch(plan))
    return null
  const active = { ...plan, uuid: plan.uuid, wallet_credit_cents: plan.wallet_credit_cents, cash_cents: plan.cash_cents }
  const provider = await loadProvider()
  let failure: ProviderFailure | null = null
  let createFailed = false
  const state = provider
    ? await attemptTransfer(active, provider, now, renew, () => { createFailed = true }).catch((error) => {
      // A transient failure may have reached Stripe; the next attempt lists the
      // transfer group before sending anything. A refused request goes to review.
      failure = reportProviderFailure('Merchant wallet transfer attempt failed', error, { orderId, connectPaymentId: plan.id })
      return failure.permanent ? 'review' as const : 'awaiting_confirmation' as const
    })
    : 'review'
  if (state !== 'settled') {
    // Only a refusal from Stripe's transfer create itself proves the attempt was
    // declined; a permanent failure on a later list/lookup leaves an already-started
    // attempt unconfirmed so recheck preserves its full replay safety window.
    const note = state === 'review'
      ? paymentReviewNote(failure, provider ? 'records_mismatch' : 'provider_unavailable')
      : failure ? { reason: null, detail: paymentReviewNote(failure, 'retries_exhausted').detail } : { reason: null, detail: null }
    // Cancellation or another dispatch can commit during the provider calls.
    return await db.transaction(async () => {
      const current = await orderConnectPayment(orderId)
      if (!current || current.id !== plan.id || await closedBeforeDispatch(current))
        return null
      if (current.stripe_transfer_id)
        return 'settled' as const
      const reason = state === 'review' && note.reason === 'provider_refused' && current.transfer_started_at !== null && !createFailed
        ? 'records_mismatch'
        : note.reason
      await db.updateTable('order_connect_payments').set({ transfer_state: state, transfer_review_reason: reason, transfer_review_detail: note.detail })
        .where('id', '=', plan.id).where('stripe_transfer_id', 'is', null).execute()
      return state
    }, sqliteWriteOptions())
  }
  return state
}

export async function runWalletTransferJob(orderId: number, attempt: number, renew?: Renewal): Promise<void> {
  const state = await reconcileWalletTransfer(orderId, undefined, undefined, renew)
  if (state !== 'awaiting_balance' && state !== 'awaiting_confirmation')
    return
  const delay = retryDelays[attempt]
  if (delay !== undefined) {
    await enqueueTransfer(orderId, attempt + 1, delay)
  }
  else {
    // The detail, if any, is the provider's message from the last attempt.
    await db.updateTable('order_connect_payments').set({ transfer_state: 'review', transfer_review_reason: 'retries_exhausted' })
      .where('order_id', '=', orderId).where('stripe_transfer_id', 'is', null)
      .where('transfer_state', 'in', ['awaiting_balance', 'awaiting_confirmation']).execute()
  }
}

export function pendingWalletTransferRows() {
  return db.selectFrom('order_connect_payments as plan')
    .innerJoin('orders', 'orders.id', '=', 'plan.order_id')
    .leftJoin('businesses as merchant', 'merchant.id', '=', 'orders.business_id')
    .where('plan.stripe_transfer_id', 'is', null)
    .where('orders.status', 'not in', ['CANCELLED', 'REFUNDED'])
    .where('plan.transfer_state', 'in', ['awaiting_balance', 'awaiting_confirmation', 'review'])
}

export async function pendingWalletTransfers() {
  const rows = await pendingWalletTransferRows()
    .select(['plan.order_id as orderId', 'merchant.name as businessName', 'plan.currency',
      'plan.merchant_cents as merchantCents', 'plan.transfer_state as state',
      'plan.transfer_review_reason as reviewReason', 'plan.transfer_review_detail as reviewDetail'])
    .orderBy('plan.order_id', 'asc').execute()

  return rows.map(({ orderId, businessName, currency, merchantCents, state, reviewReason, reviewDetail }) => {
    if (typeof orderId !== 'number' || !Number.isSafeInteger(orderId) || orderId < 1
      || typeof merchantCents !== 'number' || !Number.isSafeInteger(merchantCents) || merchantCents < 1
      || (currency !== 'usd' && currency !== 'eur')
      || (state !== 'awaiting_balance' && state !== 'awaiting_confirmation' && state !== 'review'))
      throw new Error('Invalid pending merchant transfer')
    return {
      orderId,
      businessName: typeof businessName === 'string' ? businessName : null,
      currency,
      merchantCents,
      state,
      reviewReason: state === 'review' && PAYMENT_REVIEW_REASONS.includes(reviewReason as PaymentReviewReason) ? reviewReason as PaymentReviewReason : null,
      reviewDetail: state === 'review' && typeof reviewDetail === 'string' ? reviewDetail : null,
    }
  })
}

export async function recheckWalletTransfer(orderId: number): Promise<boolean> {
  return await db.transaction(async () => {
    const plan = await orderConnectPayment(orderId)
    if (!plan?.uuid || !isSeparateTransferPlan(plan) || plan.stripe_transfer_id
      || plan.wallet_credit_cents === null || plan.cash_cents === null
      || !['review', 'awaiting_confirmation'].includes(plan.transfer_state ?? ''))
      return false
    if (!await paidTransferOrder({ ...plan, uuid: plan.uuid, wallet_credit_cents: plan.wallet_credit_cents, cash_cents: plan.cash_cents }))
      return false
    if (plan.transfer_state === 'review') {
      await db.updateTable('order_connect_payments').set({ transfer_state: 'awaiting_confirmation', transfer_review_reason: null, transfer_review_detail: null })
        .where('id', '=', plan.id).execute()
      await enqueueTransfer(orderId, 0, 0, plan.transfer_review_reason === 'provider_refused' ? 'refused' : 'lapsed')
    }
    return true
  }, sqliteWriteOptions())
}
