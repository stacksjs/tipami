import type { Stripe } from '@stacksjs/payments'
import type { RefundAllocation } from './refund-allocation'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { raw } from 'bun-query-builder'
import { storeJob } from '@stacksjs/queue/utils'
import { reconcileTabRewards } from '../Loyalty/refunded-rewards'
import { ledgerDescription } from '../Money/entry-description'
import { dineBillingConfigured, verifiedDineRefundPayment } from './billing'
import { shareAlreadyCredited } from './compensation'
import { allocateDineRefund } from './refund-allocation'
import type { ProviderFailure } from '../Payment/provider-error'
import { paymentReviewNote, reportProviderFailure } from '../Payment/provider-error'

type Checkout = Parameters<typeof verifiedDineRefundPayment>[0]
type Refund = Pick<Stripe.Refund, 'id' | 'amount' | 'currency' | 'payment_intent' | 'metadata' | 'status'> & Partial<Pick<Stripe.Refund, 'failure_reason'>>
type ReviewReason = 'ledger' | 'payment' | 'provider' | 'confirmation' | 'failed' | 'credited'
type Outcome = { state: 'pending', refundId?: string }
  | { state: 'review', reason: ReviewReason, refundId?: string }
  | { state: 'refunded', refundId: string }

export interface DineRefundProvider {
  checkout: (id: string) => Promise<Checkout>
  refunds: (paymentId: string) => Promise<Refund[]>
  /** `attempt` counts the attempts that never paid the guest back. */
  create: (paymentId: string, amountCents: number, refundReference: string, attempt: number) => Promise<Refund>
}

const retryDelays = [15, 30, 60, 300, 900, 1800, 3600, 7200]

async function stripeDineRefunds(): Promise<DineRefundProvider | null> {
  if (!dineBillingConfigured())
    return null

  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  return {
    checkout: id => stripe.checkout.sessions.retrieve(id, { expand: ['payment_intent'] }),
    refunds: async (paymentId) => {
      const refunds: Refund[] = []
      for await (const refund of stripe.refunds.list({ payment_intent: paymentId, limit: 100 }))
        refunds.push(refund)
      return refunds
    },
    create: (paymentId, amountCents, refundReference, attempt) => stripe.refunds.create({
      payment_intent: paymentId,
      amount: amountCents,
      metadata: { tipamiDineRefund: refundReference, ...(attempt ? { tipamiDineRefundAttempt: String(attempt) } : {}) },
    }, { idempotencyKey: stacksIdempotencyKey('tipami.dine.refund', refundReference, paymentId, ...(attempt ? [String(attempt)] : [])) }),
  }
}

async function queueCheck(id: number, check: number, attempt: number, readOnly = false, delay = 0) {
  await storeJob('ReconcileDineShareRefund', {
    queue: 'dine-refunds',
    payload: { id, check, attempt, readOnly },
    delay,
    maxTries: 5,
    backoff: [5, 15, 60, 300],
  })
}

function settledShares() {
  return db.selectFrom('dine_tab_shares')
    .innerJoin('tabs', 'tabs.id', '=', 'dine_tab_shares.tab_id')
    .innerJoin('businesses', 'businesses.id', '=', 'tabs.business_id')
    .innerJoin('tables', 'tables.id', '=', 'tabs.table_id')
    .where('tabs.status', '=', 'closed')
    .where('dine_tab_shares.paid_at', 'is not', null)
    .where('dine_tab_shares.stripe_checkout_id', 'is not', null)
    .where('dine_tab_shares.stripe_payment_id', 'is not', null)
}

export async function restaurantSettledTabIds(slug: string, tabIds: number[]): Promise<Set<number>> {
  if (!tabIds.length)
    return new Set()

  const rows = await settledShares().where('businesses.slug', '=', slug)
    .where('tabs.id', 'in', tabIds).select('tabs.id as tabId').execute()
  return new Set(rows.map(row => Number(row.tabId)))
}

export async function restaurantDinePayments(slug: string, tabId?: number) {
  let query = settledShares().where('businesses.slug', '=', slug)
    .leftJoin('dine_share_refunds', 'dine_share_refunds.dine_tab_share_id', '=', 'dine_tab_shares.id')
    .select([
      'dine_tab_shares.id', 'dine_tab_shares.tab_id as tabId', 'dine_tab_shares.share_number as shareNumber',
      'dine_tab_shares.amount_cents as amountCents', 'dine_tab_shares.currency', 'dine_tab_shares.paid_at as paidAt',
      'tables.label as tableName', 'dine_share_refunds.state as refundState', 'dine_share_refunds.review_reason as refundReason',
    ])
  if (tabId !== undefined)
    query = query.where('tabs.id', '=', tabId)

  const payments = await query.orderBy('dine_tab_shares.paid_at', 'desc').orderBy('dine_tab_shares.id', 'desc')
    .limit(tabId === undefined ? 12 : 40).execute()
  return payments.map(({ refundReason, ...payment }) => refundReason === 'credited' ? { ...payment, refundState: 'credited' as const } : payment)
}

export function marketplaceDineRefundRows() {
  return settledShares().innerJoin('dine_share_refunds', 'dine_share_refunds.dine_tab_share_id', '=', 'dine_tab_shares.id')
    .where('dine_share_refunds.state', 'in', ['pending', 'review'])
    .whereRaw(raw`COALESCE(dine_share_refunds.review_reason, '') <> 'credited'`)
}

type MarketplaceDineRefund = {
  id: number
  state: 'pending' | 'review'
  reason: ReviewReason | null
  /** The provider's own words when it refused or failed the refund. */
  reasonDetail: string | null
  amountCents: number
  currency: string
  tabId: number
  shareNumber: number
  businessName: string
  tableName: string
}

export async function marketplaceDineRefunds() {
  return await marketplaceDineRefundRows()
    .select([
      'dine_share_refunds.id', 'dine_share_refunds.state', 'dine_share_refunds.review_reason as reason', 'dine_share_refunds.review_detail as reasonDetail',
      'dine_share_refunds.amount_cents as amountCents', 'dine_share_refunds.currency', 'dine_tab_shares.tab_id as tabId',
      'dine_tab_shares.share_number as shareNumber', 'businesses.name as businessName', 'tables.label as tableName',
    ])
    .orderBy('dine_share_refunds.state', 'desc').orderBy('dine_share_refunds.id').execute() as MarketplaceDineRefund[]
}

/** Null when there is no such payment; `credited` when its diner already has credit for the meal. */
export async function requestDineRefund(slug: string, shareId: number, userId: number): Promise<'pending' | 'review' | 'refunded' | 'credited' | null> {
  return await db.transaction(async () => {
    const share = await settledShares().where('businesses.slug', '=', slug).where('dine_tab_shares.id', '=', shareId)
      .select(['dine_tab_shares.tab_id', 'tabs.business_id', 'dine_tab_shares.share_number',
        'dine_tab_shares.amount_cents', 'dine_tab_shares.currency', 'dine_tab_shares.customer_id']).executeTakeFirst() as
      { customer_id: number | null, tab_id: number, business_id: number, share_number: number, amount_cents: number, currency: string } | undefined
    if (!share)
      return null

    const prior = await findRefund('dine_tab_share_id', shareId)
    if (prior)
      return prior.review_reason === 'credited' ? 'credited' : prior.state
    if (await shareAlreadyCredited(share.tab_id, { id: shareId, customerId: share.customer_id, amountCents: share.amount_cents }))
      return 'credited'

    const allocation = await allocateDineRefund(share.tab_id, Number(share.business_id), share.share_number)
    const refund = await db.insertInto('dine_share_refunds').values({
      uuid: crypto.randomUUID(),
      dine_tab_share_id: shareId,
      user_id: userId,
      state: allocation ? 'pending' : 'review',
      review_reason: allocation ? null : 'ledger',
      amount_cents: share.amount_cents,
      currency: share.currency,
      allocation: allocation ? JSON.stringify(allocation) : null,
      requested_at: Math.floor(Date.now() / 1000),
    }).returning(['id', 'state']).executeTakeFirstOrThrow()

    if (allocation)
      await queueCheck(refund.id, 0, 0)
    return refund.state
  }, sqliteWriteOptions())
}

function findRefund(column: 'id' | 'dine_tab_share_id', value: number) {
  return db.selectFrom('dine_share_refunds').where(column, '=', value).selectAll().executeTakeFirst()
}

/** Stripe forgets an idempotency key after 24 hours. Past this, a request it holds no refund for was never carried out. */
const FORGOTTEN_SECONDS = 25 * 3600

/**
 * An operator's second look at a refund in review.
 *
 * One Stripe failed, or was never asked for, is asked for again as a new
 * attempt. Anything still in doubt is only read, so no guest is paid twice.
 * `credited` when the diner was given Tipami credit since, which closes it.
 */
export async function recheckDineRefund(id: number, now = Math.floor(Date.now() / 1000)): Promise<boolean | 'credited'> {
  return await db.transaction(async () => {
    const refund = await findRefund('id', id)
    if (!refund || refund.state === 'refunded')
      return false
    if (refund.state === 'pending')
      return true
    if (refund.review_reason === 'credited')
      return 'credited'

    const allocation = refund.allocation ?? await laterAllocation(refund.dine_tab_share_id)
    if (!allocation)
      return false
    const again = refund.review_reason === 'failed' || refund.review_reason === 'ledger'
      || (!refund.stripe_refund_id && now - refund.requested_at >= FORGOTTEN_SECONDS)
    if (again && await closeIfCredited(refund))
      return 'credited'
    const next = refund.check_number + 1
    await db.updateTable('dine_share_refunds').set({
      state: 'pending', review_reason: null, review_detail: null, check_number: next, allocation,
      ...(again ? { attempt: refund.attempt + 1, requested_at: now, stripe_refund_id: null } : {}),
    }).where('id', '=', id).execute()
    await queueCheck(id, next, 0, !again)
    return true
  }, sqliteWriteOptions())
}

/** Close a refund that never went through when its diner holds credit for the meal: both would pay them twice. */
async function closeIfCredited(refund: RefundRequest): Promise<boolean> {
  const share = await db.selectFrom('dine_tab_shares').where('id', '=', refund.dine_tab_share_id)
    .select(['tab_id', 'customer_id', 'amount_cents']).executeTakeFirstOrThrow()
  if (!await shareAlreadyCredited(share.tab_id, { id: refund.dine_tab_share_id, customerId: share.customer_id, amountCents: share.amount_cents }))
    return false
  await db.updateTable('dine_share_refunds').set({
    review_reason: 'credited', review_detail: null, check_number: refund.check_number + 1, updated_at: new Date().toISOString(),
  }).where('id', '=', refund.id).execute()
  return true
}

/** A bill whose ledger did not add up when its refund was requested may do so now. */
async function laterAllocation(shareId: number): Promise<string | null> {
  const share = await db.selectFrom('dine_tab_shares').innerJoin('tabs', 'tabs.id', '=', 'dine_tab_shares.tab_id')
    .where('dine_tab_shares.id', '=', shareId)
    .select(['dine_tab_shares.tab_id as tabId', 'dine_tab_shares.share_number as number', 'tabs.business_id as businessId']).executeTakeFirst()
  const allocation = share && await allocateDineRefund(Number(share.tabId), Number(share.businessId), Number(share.number))
  return allocation ? JSON.stringify(allocation) : null
}

/**
 * Record that a guest whose card would not take the refund was paid back
 * another way. The meal is refunded either way; a restaurant that paid from its
 * own till is owed the money Stripe left with Tipami.
 */
export async function settleDineRefundOutside(id: number, by: 'restaurant' | 'platform', userId: number): Promise<boolean | 'credited'> {
  return await db.transaction(async () => {
    const refund = await findRefund('id', id)
    const allocation = refund && allocationOf(refund)
    if (!refund || !allocation || refund.state !== 'review' || refund.review_reason !== 'failed')
      return refund?.review_reason === 'credited' && 'credited'
    if (await closeIfCredited(refund))
      return 'credited'

    await writeRefundLedger(refund, allocation, false)
    const share = await db.selectFrom('dine_tab_shares').innerJoin('tabs', 'tabs.id', '=', 'dine_tab_shares.tab_id')
      .where('dine_tab_shares.id', '=', refund.dine_tab_share_id).select(['tabs.id as tabId', 'tabs.business_id as businessId']).executeTakeFirstOrThrow()
    if (by === 'restaurant') {
      await db.insertInto('ledger_entries').values(sumByOrder(allocation).map(([orderId, cents]) => ({
        uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business' as const, party_id: Number(share.businessId), kind: 'adjustment' as const,
        amount_cents: cents, currency: refund.currency, ...ledgerDescription('dine_refund_paid_directly'),
        external_reference: `${refundReference(refund)}:paid:order:${orderId}`,
      }))).execute()
    }
    await db.updateTable('dine_share_refunds').set({
      state: 'refunded', review_reason: null, review_detail: null, settled_outside_by: by, user_id: userId,
      refunded_at: Math.floor(Date.now() / 1000), check_number: refund.check_number + 1, updated_at: new Date().toISOString(),
    }).where('id', '=', id).execute()
    await reconcileTabRewards(Number(share.tabId))
    return true
  }, sqliteWriteOptions())
}

function sumByOrder(allocation: RefundAllocation[]): Array<[number, number]> {
  const orders = new Map<number, number>()
  for (const row of allocation)
    orders.set(row.orderId, (orders.get(row.orderId) ?? 0) + row.cents)
  return [...orders]
}

type RefundRequest = NonNullable<Awaited<ReturnType<typeof findRefund>>>
type Share = Parameters<typeof verifiedDineRefundPayment>[1]

function refundMatches(refund: Refund, request: RefundRequest, paymentId: string) {
  return refund.id.startsWith('re_') && (!request.stripe_refund_id || request.stripe_refund_id === refund.id)
    && refund.payment_intent === paymentId && refund.metadata?.tipamiDineRefund === request.uuid
    && refund.amount === request.amount_cents && refund.currency === request.currency
}

function allocationOf(request: RefundRequest): RefundAllocation[] | null {
  const allocation: RefundAllocation[] | null = request.allocation ? JSON.parse(request.allocation) : null
  return allocation?.length && allocation.reduce((sum, row) => sum + row.cents, 0) === request.amount_cents ? allocation : null
}

/** Each attempt writes, and may take back, its own ledger rows. */
function refundReference(request: RefundRequest): string {
  return `dine-share-refund:${request.id}${request.attempt ? `:attempt:${request.attempt}` : ''}`
}

async function writeRefundLedger(request: RefundRequest, allocation: RefundAllocation[], failed: boolean) {
  await db.insertInto('ledger_entries').values(allocation.map(row => ({
    uuid: crypto.randomUUID(),
    order_id: row.orderId,
    party_type: row.partyType,
    party_id: row.partyId,
    kind: 'refund' as const,
    amount_cents: failed ? row.cents : -row.cents,
    currency: request.currency,
    ...ledgerDescription(failed ? 'dine_refund_failed' : 'dine_share_refund'),
    external_reference: `${refundReference(request)}:${failed ? 'failed:' : ''}order:${row.orderId}:party:${row.partyType}`,
  }))).execute()
}

/** Apply a signed terminal event to its own payment, independent of worker timing. */
export async function recordDineRefundEvent(refund: Refund): Promise<void> {
  const reference = refund.metadata?.tipamiDineRefund
  const failed = refund.status === 'failed' || refund.status === 'canceled'
  if (!reference || (!failed && refund.status !== 'succeeded'))
    return

  await db.transaction(async () => {
    const request = await db.selectFrom('dine_share_refunds').where('uuid', '=', reference).selectAll().executeTakeFirst()
    if (!request || request.review_reason === 'failed' || request.review_reason === 'credited' || request.settled_outside_by || (request.state === 'refunded' && !failed))
      return
    // Late word about an earlier attempt says nothing about this one.
    if (failed && Number(refund.metadata?.tipamiDineRefundAttempt ?? 0) !== request.attempt)
      return

    const share = await db.selectFrom('dine_tab_shares').where('id', '=', request.dine_tab_share_id)
      .select(['tab_id', 'stripe_payment_id', 'amount_cents', 'currency', 'paid_at']).executeTakeFirst()
    if (!share?.paid_at || !share.stripe_payment_id || share.amount_cents !== request.amount_cents
      || share.currency !== request.currency || !refundMatches(refund, request, share.stripe_payment_id))
      return

    const allocation = allocationOf(request)
    if (!allocation)
      return

    if (!failed || request.state === 'refunded')
      await writeRefundLedger(request, allocation, failed)

    await db.updateTable('dine_share_refunds').set({
      state: failed ? 'review' : 'refunded',
      review_reason: failed ? 'failed' : null,
      review_detail: failed ? `refund_failed: ${refund.failure_reason ?? 'unknown'}`.slice(0, 500) : null,
      stripe_refund_id: refund.id,
      refunded_at: failed ? request.refunded_at : Math.floor(Date.now() / 1000),
      check_number: request.check_number + 1,
      updated_at: new Date().toISOString(),
    }).where('id', '=', request.id).execute()
    await reconcileTabRewards(Number(share.tab_id))
  }, sqliteWriteOptions())
}

async function dineRefundOutcome(request: RefundRequest, share: Share, provider: DineRefundProvider, readOnly: boolean): Promise<Outcome> {
  if (!request.uuid || !share.paid_at || !share.stripe_checkout_id
    || request.amount_cents !== share.amount_cents || request.currency !== share.currency)
    return { state: 'review', reason: 'payment' }

  const checkout = await provider.checkout(share.stripe_checkout_id)
  const paymentId = verifiedDineRefundPayment(checkout, share)
  if (!paymentId)
    return { state: 'review', reason: 'payment' }

  // The attempts before this one paid nothing back.
  const all = await provider.refunds(paymentId)
  const earlier = all.filter(refund => (refund.status === 'failed' || refund.status === 'canceled')
    && refund.metadata?.tipamiDineRefund === request.uuid && Number(refund.metadata.tipamiDineRefundAttempt ?? 0) < request.attempt)
  const refunds = all.filter(refund => !earlier.includes(refund))
  if (refunds.length > 1)
    return { state: 'review', reason: 'provider' }

  let refund = refunds[0]
  if (!refund) {
    if (request.stripe_refund_id)
      return { state: 'pending' }
    // Stripe may prune idempotency keys after 24 hours. Leave enough time for
    // network retries, and let operators only re-read an ambiguous result.
    if (readOnly || Date.now() / 1000 - request.requested_at >= 23 * 3600)
      return { state: 'review', reason: 'confirmation' }
    refund = await provider.create(paymentId, request.amount_cents, request.uuid, request.attempt)
  }
  if (!refundMatches(refund, request, paymentId))
    return { state: 'review', reason: 'provider' }

  if (refund.status === 'succeeded')
    return { state: 'refunded', refundId: refund.id }
  if (refund.status === 'pending')
    return { state: 'pending', refundId: refund.id }
  return { state: 'review', reason: refund.status === 'failed' || refund.status === 'canceled' ? 'failed' : 'provider', refundId: refund.id }
}

export async function reconcileDineShareRefund(
  id: number,
  check: number,
  attempt: number,
  readOnly: boolean,
  loadProvider = stripeDineRefunds,
): Promise<void> {
  const request = await findRefund('id', id)
  if (!request || request.state !== 'pending' || request.check_number !== check)
    return

  const share = await db.selectFrom('dine_tab_shares').where('id', '=', request.dine_tab_share_id).selectAll().executeTakeFirst()
  const allocation = allocationOf(request)
  let outcome: Outcome = { state: 'review', reason: 'ledger' }
  // The provider's last words, shown beside the review reason.
  let failure: ProviderFailure | null = null
  if (allocation) {
    try {
      const provider = await loadProvider()
      outcome = provider && share ? await dineRefundOutcome(request, share, provider, readOnly) : { state: 'pending' }
    }
    catch (error) {
      // A transient failure may have reached Stripe, and the next check reads
      // the payment's refunds before asking again. A refused request is final.
      failure = reportProviderFailure('Dine share refund attempt failed', error, { dineShareRefundId: id, attempt })
      outcome = failure.permanent ? { state: 'review', reason: 'provider' } : { state: 'pending' }
    }
  }

  await db.transaction(async () => {
    const current = await findRefund('id', id)
    if (!current || current.state !== 'pending' || current.check_number !== check)
      return

    const updated = {
      check_number: check + 1,
      stripe_refund_id: outcome.refundId ?? current.stripe_refund_id,
      updated_at: new Date().toISOString(),
    }
    if (outcome.state === 'refunded' && allocation) {
      await writeRefundLedger(current, allocation, false)
      await db.updateTable('dine_share_refunds').set({
        ...updated, state: 'refunded', refunded_at: Math.floor(Date.now() / 1000), review_reason: null, review_detail: null,
      }).where('id', '=', id).execute()
      if (share)
        await reconcileTabRewards(Number(share.tab_id))
      return
    }

    const delay = retryDelays[attempt]
    if (outcome.state === 'pending' && delay !== undefined) {
      await db.updateTable('dine_share_refunds').set(updated).where('id', '=', id).execute()
      await queueCheck(id, check + 1, attempt + 1, readOnly, delay)
      return
    }

    await db.updateTable('dine_share_refunds').set({
      ...updated,
      state: 'review',
      review_reason: outcome.state === 'review' ? outcome.reason : 'confirmation',
      review_detail: paymentReviewNote(failure, 'retries_exhausted').detail,
    }).where('id', '=', id).execute()
  }, sqliteWriteOptions())
}
