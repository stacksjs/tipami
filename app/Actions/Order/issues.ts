import { evaluateBuyerIssueRisk, faultPartyForIssue } from '@stacksjs/commerce/issues'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import type { OrderIssueDecision } from '../../Validators/OrderIssueDecision'
import { roundRefundedCents } from '../Dine/compensation'
import { reconcileRefundedRewards } from '../Loyalty/refunded-rewards'
import { paymentWasReversed } from '../Payment/reversals'
import { recordSupportCreditLedger } from './support-refund-ledger'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerIdsForBuyer } from '../Visitor/identity'
import { notifyBuyerOrderMilestone } from '../Notify/dispatch'
import { PAYMENT_REVIEW_REASONS } from '../Payment/provider-error'
import type { PaymentReviewReason } from '../Payment/provider-error'
import { allocateOrderIssue, issueAmounts, parseAffectedItems } from './issue-allocation'
import { enqueueIssueRefund, supportRefundSettlementReview } from './issue-refund'
import { orderInstant } from './arrival-window'
import { linkedBuyerCustomers } from './buyer-identity'
import { orderPaymentSettled, settledOrderPayment } from './settled-payment'
import { creditedLines, removedItemIds, substitutionCredits } from './substitution-credit'
import type { OrderIssueReimbursementRecord, ReimbursementMethod } from './support-refund-settlement'
import { t, translateFor } from '../Locale/translate'

export type OrderIssueCategory
  = | 'missing_item'
    | 'wrong_item'
    | 'damaged_in_transit'
    | 'cold_or_late'
    | 'never_delivered'

type IssueFaultParty = 'merchant' | 'courier' | 'platform'

export interface ReportIssueInput {
  category: OrderIssueCategory
  affectedItems?: Array<{ orderItemId: number, quantity?: number }>
  description?: string
  photoUuid?: string | null
  preferCredit?: boolean
}

interface BuyerIssueReimbursement {
  method: ReimbursementMethod
  amountCents: number
  currency: string
  reimbursedAt: string
}

export interface OrderIssueRecord {
  id: number
  uuid: string
  orderId: number
  category: OrderIssueCategory
  description: string
  photoUuid: string | null
  requestedCents: number
  approvedCents: number
  taxRefundCents: number
  feeRefundCents: number
  faultParty: IssueFaultParty
  resolutionType: 'refund' | 'credit' | 'pending_review' | 'rejected'
  status: string
  refundConfirmed: boolean
  walletRestoredCents: number
  reimbursement: BuyerIssueReimbursement | null
  riskScore: number
  createdAt: string | null
}

interface ReportableItem {
  id: number
  name: string
  quantity: number
}

const REPORTABLE_ORDER_STATUSES = ['DELIVERED', 'OUT_FOR_DELIVERY', 'SHIPPED']

function faultPartyFor(category: OrderIssueCategory): IssueFaultParty {
  return faultPartyForIssue(category)
}

function evaluateRisk(input: {
  completedOrders: number
  recentIssues30d: number
  lifetimeIssues: number
  requestedCents: number
}): { decision: 'auto_approve' | 'credit_only' | 'manual_review', score: number } {
  const assessment = evaluateBuyerIssueRisk({
    completedOrderCount: input.completedOrders,
    recentIssueCount30d: input.recentIssues30d,
    lifetimeIssueCount: input.lifetimeIssues,
    requestedRefundCents: input.requestedCents,
    hasPhotoEvidence: false,
  })
  return { decision: assessment.decision, score: assessment.riskScore }
}

function shapeReimbursement(row: Record<string, unknown>): OrderIssueReimbursementRecord | null {
  if (!row.reimbursement_uuid)
    return null
  return {
    uuid: String(row.reimbursement_uuid),
    method: row.reimbursement_method === 'external_transfer' ? 'external_transfer' : 'wallet_credit',
    amountCents: Number(row.reimbursement_amount_cents ?? 0),
    currency: String(row.reimbursement_currency ?? 'usd').toLowerCase(),
    reference: String(row.reimbursement_reference ?? ''),
    originalStripeRefundId: String(row.reimbursement_original_refund_id ?? ''),
    note: String(row.reimbursement_note ?? ''),
    reimbursedAt: String(row.reimbursement_at ?? ''),
  }
}

function shapeIssue(row: Record<string, unknown>): OrderIssueRecord {
  const walletRestoredCents = Number(row.wallet_restored_cents ?? 0)
  const fullReimbursement = shapeReimbursement(row)
  const reimbursement: BuyerIssueReimbursement | null = fullReimbursement && row.status === 'refund_reimbursed'
    ? {
        method: fullReimbursement.method,
        amountCents: fullReimbursement.amountCents,
        currency: fullReimbursement.currency,
        reimbursedAt: fullReimbursement.reimbursedAt,
      }
    : null
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    orderId: Number(row.order_id),
    category: String(row.category) as OrderIssueCategory,
    description: String(row.description ?? ''),
    photoUuid: row.photo_uuid ? String(row.photo_uuid) : null,
    requestedCents: Number(row.requested_cents ?? 0),
    approvedCents: Number(row.approved_cents ?? 0),
    taxRefundCents: Number(row.tax_refund_cents ?? 0),
    feeRefundCents: Number(row.fee_refund_cents ?? 0),
    faultParty: String(row.fault_party ?? 'platform') as IssueFaultParty,
    resolutionType: String(row.resolution_type ?? 'pending_review') as OrderIssueRecord['resolutionType'],
    status: String(row.status ?? 'open'),
    refundConfirmed: row.status === 'refunded' && (Boolean(row.stripe_refund_id) || walletRestoredCents > 0),
    walletRestoredCents,
    reimbursement,
    riskScore: Number(row.risk_score ?? 0),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

type IssueReportError = { ok: false, status: 403 | 404 | 409 | 422, reason: string }

/** A claim at or above this goes to a person, whatever the buyer's history: instant money that size is what farming is for. */
const ISSUE_HIGH_VALUE_CENTS = 5000

/** How long past its promised time an order still on the road may be reported as never delivered. */
const NEVER_DELIVERED_GRACE_MINUTES = 45

/** Why a claim waits for a person instead of being paid now. Stored on `order_issues.review_reason`. */
type IssueReviewReason
  = | 'claim_risk'
    | 'high_value_claim'
    | 'new_buyer'
    | 'delivery_proof'
    | 'delivery_overdue'
    | 'dine_in_refund'
    | 'dine_share_refunded'
    | 'payment_reversed'

const ISSUE_REVIEW_REASONS: readonly IssueReviewReason[] = ['claim_risk', 'high_value_claim', 'new_buyer', 'delivery_proof', 'delivery_overdue', 'dine_in_refund', 'dine_share_refunded', 'payment_reversed']

/**
 * Why an open claim is in the operator's queue: a claim reason while it waits
 * for a decision, a payment reason once its refund went to review. Only the
 * reason that fits the claim's state is shown, never a stale one.
 */
function queueReviewReason(status: unknown, reason: unknown): IssueReviewReason | PaymentReviewReason | null {
  if (status === 'needs_review')
    return ISSUE_REVIEW_REASONS.includes(reason as IssueReviewReason) ? reason as IssueReviewReason : null
  if (status === 'refund_review' || status === 'refund_uncertain' || status === 'refund_failed' || status === 'refund_settlement_review')
    return PAYMENT_REVIEW_REASONS.includes(reason as PaymentReviewReason) ? reason as PaymentReviewReason : null
  return null
}

/**
 * The self-serve policy: which claims are paid at once and which wait.
 *
 * Instant money, as a card refund or as wallet credit, is only for a buyer the
 * marketplace already knows (an earlier paid order delivered), for a claim
 * below the high-value line that the risk score lets through. Everything the
 * score would only allow as credit goes to a person too: credit is money, and
 * an instant credit is as farmable as an instant refund.
 */
function issueReviewReason(claim: {
  decision: 'auto_approve' | 'credit_only' | 'manual_review'
  requestedCents: number
  priorCompletedOrders: number
  deliveryReview: 'delivery_proof' | 'delivery_overdue' | null
  dineIn: boolean
  /** Money for this order has already gone back another way. */
  returned: 'dine_share_refunded' | 'payment_reversed' | null
}): IssueReviewReason | null {
  if (claim.returned)
    return claim.returned
  if (claim.deliveryReview)
    return claim.deliveryReview
  if (claim.requestedCents >= ISSUE_HIGH_VALUE_CENTS)
    return 'high_value_claim'
  if (claim.decision !== 'auto_approve')
    return 'claim_risk'
  if (claim.priorCompletedOrders < 1)
    return 'new_buyer'
  // A table's card payments are refunded share by share from the tab, never
  // by the order refund queue, so a dine-in refund request is decided by hand.
  if (claim.dineIn)
    return 'dine_in_refund'
  return null
}

/**
 * Whether a never-delivered claim can be made now, and whether it needs a person.
 *
 * Allowed once the order is marked delivered, or once an order still on the
 * road is well past its promised time. A courier's PIN-checked handover or
 * drop-off photo is evidence the food arrived, so a claim against it is
 * reviewed rather than paid; so is one against an order still on the road.
 */
async function neverDeliveredClaim(order: Record<string, unknown>, now = Date.now()): Promise<
  { ok: true, review: 'delivery_proof' | 'delivery_overdue' | null } | { ok: false, refusal: IssueReportError }
> {
  if (order.status !== 'DELIVERED') {
    const promised = orderInstant(order.scheduled_for)
      ?? ((orderInstant(order.created_at) ?? now) + Math.max(0, Number(order.estimated_delivery_time ?? 0) || 0) * 60_000)
    if (now < promised + NEVER_DELIVERED_GRACE_MINUTES * 60_000)
      return { ok: false, refusal: { ok: false, status: 409, reason: t('refusals.issue_too_early') } }
    return { ok: true, review: 'delivery_overdue' }
  }

  if (String(order.dropoff_pin_code ?? '').trim())
    return { ok: true, review: 'delivery_proof' }
  const photo = await db.selectFrom('order_photos').where('order_id', '=', Number(order.id))
    .where('kind', '=', 'dropoff').where('uploader', '=', 'courier').select('id').executeTakeFirst()
  return { ok: true, review: photo ? 'delivery_proof' : null }
}

export async function reportOrderIssue(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
  input: ReportIssueInput,
): Promise<{ ok: true, issue: OrderIssueRecord } | IssueReportError> {
  const categoryCheck = await validateActionPayload(
    { category: input.category },
    { category: 'order-issue-category' },
  )
  if (!categoryCheck.valid)
    return { ok: false, status: 422, reason: t('refusals.issue_category') }

  const saved = await db.transaction(() => writeOrderIssue(trackingToken, buyer, input), sqliteWriteOptions())
  if (!saved.ok)
    return saved

  const { issue, customerId, businessId } = saved
  const business = await db.selectFrom('businesses').where('id', '=', businessId).select('name').executeTakeFirst()
  await notifyBuyerOrderMilestone({
    orderId: issue.orderId,
    customerId,
    trackingToken,
    businessName: String(business?.name ?? 'Tipami'),
    stage: `issue_${issue.status}`,
    headline: locale => translateFor(issue.resolutionType === 'credit' ? 'order_issue_push.credit_title' : 'order_issue_push.received_title', locale),
    detail: locale => translateFor(issue.resolutionType === 'credit'
      ? 'order_issue_push.credit_body'
      : issue.resolutionType === 'refund' ? 'order_issue_push.refund_body' : 'order_issue_push.received_body', locale),
  })
  return { ok: true, issue }
}

async function writeOrderIssue(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
  input: ReportIssueInput,
): Promise<{ ok: true, issue: OrderIssueRecord, customerId: number, businessId: number } | IssueReportError> {
  const order = await db.selectFrom('orders')
    .where('tracking_token', '=', trackingToken)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!order)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!order.customer_id || !customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: t('refusals.issue_buyer_only') }

  if (!REPORTABLE_ORDER_STATUSES.includes(String(order.status)))
    return { ok: false, status: 409, reason: t('refusals.issue_not_ready') }

  const orderId = Number(order.id)
  const customerId = Number(order.customer_id)

  // Money goes back only after money came in: a card or bank payment the
  // provider confirmed, credit captured for the whole total, or a paid tab.
  if (!await orderPaymentSettled(orderId))
    return { ok: false, status: 409, reason: t('refusals.issue_unpaid') }

  const delivery = input.category === 'never_delivered' ? await neverDeliveredClaim(order) : null
  if (delivery && !delivery.ok)
    return delivery.refusal

  const items = await db.selectFrom('order_items')
    .where('order_id', '=', orderId)
    .orderBy('id')
    .select(['id', 'price', 'quantity'])
    .execute() as Parameters<typeof allocateOrderIssue>[1]
  const priorIssues = await db.selectFrom('order_issues')
    .where('order_id', '=', orderId)
    .where('status', '!=', 'rejected')
    .select(['category', 'affected_items_json', 'approved_cents', 'requested_cents', 'tax_refund_cents', 'fee_refund_cents'])
    .execute() as Parameters<typeof allocateOrderIssue>[2]

  const credits = await substitutionCredits(orderId)
  const allocation = allocateOrderIssue(issueAmounts(order), creditedLines(items, credits), [...priorIssues, ...credits.prior], input)
  if (!allocation.ok)
    return allocation

  const { requestedCents, taxRefundCents, feeRefundCents, affectedItems } = allocation
  const shareRefundCents = order.tab_id == null ? 0 : await roundRefundedCents(orderId)
  if (shareRefundCents > 0 && requestedCents > await uncompensatedCents(orderId, Number(order.total_amount), shareRefundCents))
    return { ok: false, status: 409, reason: t('refusals.issue_already_refunded') }

  // Claim history across the buyer's identity, not this one customer row: a
  // fresh browser token makes a fresh row, so per-row counts never add up.
  const identity = await linkedBuyerCustomers(customerIds)
  const marks = identity.map(() => '?').join(',')
  const [historyRow] = await db.unsafe(`
    SELECT
      (SELECT COUNT(*) FROM orders WHERE customer_id IN (${marks}) AND status = 'DELIVERED' AND id <> ?
        AND ${settledOrderPayment}) AS completed_orders,
      (SELECT COUNT(*) FROM order_issues WHERE customer_id IN (${marks}) AND created_at >= datetime('now', '-30 days')) AS recent_30d,
      (SELECT COUNT(*) FROM order_issues WHERE customer_id IN (${marks})) AS lifetime_issues
  `, [...identity, orderId, ...identity, ...identity]).execute() as Array<{ completed_orders: number, recent_30d: number, lifetime_issues: number }>

  const completedOrders = Number(historyRow?.completed_orders ?? 0)
  const risk = evaluateRisk({
    completedOrders,
    recentIssues30d: Number(historyRow?.recent_30d ?? 0),
    lifetimeIssues: Number(historyRow?.lifetime_issues ?? 0),
    requestedCents,
  })
  const reviewReason = issueReviewReason({
    decision: risk.decision,
    requestedCents,
    priorCompletedOrders: completedOrders,
    deliveryReview: delivery?.ok ? delivery.review : null,
    dineIn: String(order.order_type) === 'DINE_IN' && !input.preferCredit,
    returned: await paymentWasReversed(orderId) ? 'payment_reversed' : shareRefundCents > 0 ? 'dine_share_refunded' : null,
  })

  const faultParty = faultPartyFor(input.category)
  const resolutionType: OrderIssueRecord['resolutionType'] = reviewReason
    ? 'pending_review'
    : input.preferCredit
      ? 'credit'
      : 'refund'
  const status = resolutionType === 'pending_review'
    ? 'needs_review'
    : resolutionType === 'credit'
      ? 'credit_issued'
      : 'refund_pending'
  const approvedCents = resolutionType === 'pending_review' ? 0 : requestedCents
  const currency = String(order.currency ?? 'usd')
  const uuid = crypto.randomUUID()

  const issue = await db.insertInto('order_issues').values({
    uuid,
    order_id: orderId,
    customer_id: customerId,
    category: input.category,
    affected_items_json: JSON.stringify(affectedItems),
    description: String(input.description ?? '').trim().slice(0, 1000),
    photo_uuid: input.photoUuid ? String(input.photoUuid).trim().slice(0, 64) : null,
    requested_cents: requestedCents,
    approved_cents: approvedCents,
    tax_refund_cents: taxRefundCents,
    fee_refund_cents: feeRefundCents,
    fault_party: faultParty,
    resolution_type: resolutionType,
    risk_score: risk.score,
    status,
    review_reason: reviewReason,
    resolved_at: resolutionType === 'credit' ? new Date().toISOString() : null,
  } as never).returning('id').executeTakeFirstOrThrow()

  if (resolutionType === 'credit' && approvedCents > 0) {
    await db.insertInto('store_credits').values({
      uuid: crypto.randomUUID(),
      customer_id: customerId,
      business_id: null,
      amount_cents: approvedCents,
      currency,
      reason: `Order #${orderId} issue credit (${input.category})`,
      order_id: orderId,
    } as never).executeTakeFirst()
    await recordSupportCreditLedger(
      { uuid, order_id: orderId, approved_cents: approvedCents, tax_refund_cents: taxRefundCents, fault_party: faultParty },
      { business_id: Number(order.business_id), currency },
    )
    await reconcileRefundedRewards(orderId)
  }

  if (resolutionType === 'refund')
    await enqueueIssueRefund(Number(issue.id))

  const created = await db.selectFrom('order_issues').where('uuid', '=', uuid).selectAll().executeTakeFirstOrThrow()
  return { ok: true, issue: shapeIssue(created), customerId, businessId: Number(order.business_id) }
}

/** What is left of a round to compensate, after its table's share refunds and the claims already paid. */
async function uncompensatedCents(orderId: number, totalCents: number, shareRefundCents: number): Promise<number> {
  const [row] = await db.unsafe(`
    SELECT COALESCE(SUM(approved_cents), 0) AS paid FROM order_issues
    WHERE order_id = ? AND status NOT IN ('rejected', 'needs_review', 'credit_superseded', 'refund_superseded')
  `, [orderId]).execute() as Array<{ paid: number }>
  return totalCents - shareRefundCents - Number(row?.paid ?? 0)
}

export async function listOrderIssues(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<{ ok: true, issues: OrderIssueRecord[], canReport: boolean, reportableItems: ReportableItem[], reorderOrderId: number | null } | { ok: false, status: 403 | 404, reason: string }> {
  const order = await db.selectFrom('orders').where('tracking_token', '=', trackingToken).select(['id', 'customer_id', 'status']).executeTakeFirst()
  if (!order)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!order.customer_id || !customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: t('refusals.issue_view') }

  const rows = await db.unsafe(`
    SELECT issue.*, COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
      WHERE restoration.order_issue_id = issue.id), 0) AS wallet_restored_cents,
      reimbursement.uuid AS reimbursement_uuid,
      reimbursement.method AS reimbursement_method,
      reimbursement.amount_cents AS reimbursement_amount_cents,
      reimbursement.currency AS reimbursement_currency,
      reimbursement.reference AS reimbursement_reference,
      reimbursement.original_stripe_refund_id AS reimbursement_original_refund_id,
      reimbursement.note AS reimbursement_note,
      reimbursement.reimbursed_at AS reimbursement_at
    FROM order_issues AS issue
    LEFT JOIN order_issue_reimbursements AS reimbursement ON reimbursement.order_issue_id = issue.id
    WHERE issue.order_id = ? ORDER BY issue.id DESC
  `, [order.id]).execute() as Array<Record<string, unknown>>

  const canReport = REPORTABLE_ORDER_STATUSES.includes(String(order.status)) && await orderPaymentSettled(Number(order.id))
  const lines = canReport
    ? await db.selectFrom('order_items')
        .leftJoin('products', 'products.id', '=', 'order_items.product_id')
        .where('order_items.order_id', '=', Number(order.id))
        .orderBy('order_items.id')
        .select(['order_items.id', 'order_items.quantity', 'order_items.product_name', 'products.name as catalog_name'])
        .execute()
    : []
  const removed = await removedItemIds([Number(order.id)])
  const reportableItems = lines.filter(line => !removed.has(Number(line.id))).map(line => ({
    id: Number(line.id),
    name: String(line.product_name ?? line.catalog_name ?? ''),
    quantity: Number(line.quantity),
  }))
  return {
    ok: true,
    issues: rows.map(shapeIssue),
    canReport,
    reportableItems,
    reorderOrderId: order.status === 'DELIVERED' ? Number(order.id) : null,
  }
}

export const supportNeedsAttention = "status IN ('needs_review', 'refund_review', 'refund_uncertain', 'refund_failed', 'refund_settlement_review')"
export const supportProcessing = "status IN ('refund_pending', 'refund_processing')"

export async function openAdminOrderIssues(includeResolved = false, orderId?: number) {
  const rows = await db.unsafe(`
    WITH support_issues AS (
      SELECT issues.*, orders.currency, orders.status AS order_status, businesses.name AS business_name,
        COALESCE(issues.resolved_at, strftime('%Y-%m-%dT%H:%M:%fZ', issues.created_at)) AS history_at,
        EXISTS (SELECT 1 FROM order_connect_payments WHERE order_connect_payments.order_id = issues.order_id) AS connected_payment,
        (SELECT MIN(review.id) FROM order_issues AS review
          WHERE review.order_id = issues.order_id AND review.status = 'refund_settlement_review') AS settlement_review_id,
        COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
          WHERE restoration.order_issue_id = issues.id), 0) AS wallet_restored_cents,
        reimbursement.uuid AS reimbursement_uuid,
        reimbursement.method AS reimbursement_method,
        reimbursement.amount_cents AS reimbursement_amount_cents,
        reimbursement.currency AS reimbursement_currency,
        reimbursement.reference AS reimbursement_reference,
        reimbursement.original_stripe_refund_id AS reimbursement_original_refund_id,
        reimbursement.note AS reimbursement_note,
        reimbursement.reimbursed_at AS reimbursement_at,
        EXISTS (
          SELECT 1 FROM ledger_entries
          WHERE ledger_entries.order_id = issues.order_id
            AND ledger_entries.kind = 'refund'
            AND ledger_entries.external_reference = 'order-issue:' || issues.uuid
        ) AS ledger_only
      FROM order_issues AS issues
      JOIN orders ON orders.id = issues.order_id
      LEFT JOIN businesses ON businesses.id = orders.business_id
      LEFT JOIN order_issue_reimbursements AS reimbursement ON reimbursement.order_issue_id = issues.id
      ${orderId === undefined ? '' : 'WHERE issues.order_id = ?'}
    ), recent_resolutions AS (
      SELECT id FROM support_issues
      WHERE ? = 1 AND (
        (resolved_at IS NOT NULL AND (
          status IN ('credit_issued', 'rejected')
          OR (status = 'refunded' AND (stripe_refund_id IS NOT NULL OR wallet_restored_cents > 0))
          OR (status = 'refund_reimbursed' AND reimbursement_uuid IS NOT NULL)
        ))
        ${orderId === undefined ? '' : "OR status = 'refund_superseded'"}
      )
      ORDER BY history_at DESC, id DESC ${orderId === undefined ? 'LIMIT 20' : ''}
    )
    SELECT *, id IN (SELECT id FROM recent_resolutions) AS recent_resolution FROM support_issues
    WHERE (${supportNeedsAttention} OR ${supportProcessing})
      OR (
        status IN ('auto_approved', 'refunded') AND resolution_type = 'refund'
        AND stripe_refund_id IS NULL AND wallet_restored_cents = 0 AND ledger_only = 1
      )
      OR id IN (SELECT id FROM recent_resolutions)
    ORDER BY recent_resolution ASC,
      CASE status WHEN 'refund_settlement_review' THEN 0 WHEN 'needs_review' THEN 1 ELSE 2 END,
      CASE WHEN recent_resolution THEN history_at END DESC,
      CASE WHEN recent_resolution THEN id END DESC, id ASC
  `, [...(orderId === undefined ? [] : [orderId]), includeResolved ? 1 : 0]).execute() as Array<Record<string, unknown>>
  if (!rows.length)
    return []

  const itemOrderIds = [...new Set(rows.map(row => Number(row.order_id)))]
  const lines = await db.selectFrom('order_items').where('order_id', 'in', itemOrderIds)
    .select(['id', 'order_id', 'product_name']).execute()
  const names = new Map(lines.map(line => [Number(line.id), line]))
  return rows.map(row => ({
    ...shapeIssue(row),
    reimbursement: row.status === 'refund_reimbursed' ? shapeReimbursement(row) : null,
    currency: String(row.currency).toLowerCase(),
    businessName: row.business_name ? String(row.business_name) : null,
    orderClosed: ['CANCELLED', 'REFUNDED'].includes(String(row.order_status)),
    connectedPayment: Boolean(row.connected_payment),
    recentResolution: Boolean(row.recent_resolution),
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    settlementReviewRefundId: row.status === 'refund_settlement_review' && row.stripe_refund_id ? String(row.stripe_refund_id) : null,
    failedCardRefundCents: row.status === 'refund_settlement_review' && row.stripe_refund_id
      ? Number(row.approved_cents) - Number(row.wallet_restored_cents) : null,
    refundSettlementReviewId: row.settlement_review_id == null ? null : Number(row.settlement_review_id),
    reviewReason: queueReviewReason(row.status, row.review_reason),
    reviewDetail: queueReviewReason(row.status, row.review_reason) && row.review_detail ? String(row.review_detail) : null,
    historicalRefund: row.stripe_refund_id == null && Number(row.wallet_restored_cents) === 0 && row.resolution_type === 'refund'
      && ['auto_approved', 'refunded'].includes(String(row.status)) && Boolean(row.ledger_only),
    affectedItems: (parseAffectedItems(String(row.affected_items_json)) ?? []).map(({ orderItemId, quantity }) => {
      const line = names.get(orderItemId)
      return {
        orderItemId,
        quantity,
        name: line && Number(line.order_id) === Number(row.order_id) ? line.product_name : null,
      }
    }),
  }))
}

export async function decideAdminOrderIssue(
  issueId: number,
  rawDecision: unknown,
): Promise<{ ok: true, issue: OrderIssueRecord } | { ok: false, reason: string, status?: 409 }> {
  const decisionCheck = await validateActionPayload(
    { decision: rawDecision },
    { decision: 'order-issue-decision' },
  )
  if (!decisionCheck.valid)
    return { ok: false, reason: 'Choose a valid decision for the report.' }
  const decision = decisionCheck.validated.decision as OrderIssueDecision
  return await db.transaction(async () => {
    const row = await db.selectFrom('order_issues').where('id', '=', issueId).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
    if (!row)
      return { ok: false as const, reason: 'Issue not found.' }
    if (row.status !== 'needs_review')
      return { ok: false as const, reason: 'This issue has already been decided.' }

    const order = await db.selectFrom('orders').where('id', '=', Number(row.order_id)).select(['currency', 'status', 'business_id', 'tab_id', 'total_amount']).executeTakeFirst()
    if (!order || (decision !== 'reject' && ['CANCELLED', 'REFUNDED'].includes(String(order.status))))
      return { ok: false as const, reason: 'The order is closed for this decision.' }
    if (decision !== 'reject' && !await orderPaymentSettled(Number(row.order_id)))
      return { ok: false as const, status: 409 as const, reason: 'The order was never paid, so nothing can be refunded or credited.' }
    if (decision === 'approve_refund' && await supportRefundSettlementReview(Number(row.order_id)))
      return { ok: false, status: 409, reason: 'Resolve the earlier card refund before approving another refund.' }

    const amount = decision === 'reject' ? 0 : Number(row.requested_cents ?? 0)
    if (amount > 0 && order.tab_id != null) {
      const orderId = Number(row.order_id)
      // A table pays by share, so there is no order payment for this queue to refund.
      if (decision === 'approve_refund' && !await db.selectFrom('payments').where('order_id', '=', orderId).select('id').executeTakeFirst())
        return { ok: false, status: 409, reason: 'This was paid as part of a table bill. The restaurant can refund the share from its dine-in payments, or you can approve credit.' }
      if (amount > await uncompensatedCents(orderId, Number(order.total_amount), await roundRefundedCents(orderId)))
        return { ok: false, status: 409, reason: 'The restaurant has already refunded this meal on the table bill.' }
    }
    const nextStatus = decision === 'reject' ? 'rejected' : decision === 'approve_credit' ? 'credit_issued' : 'refund_pending'
    const nextRes = decision === 'reject' ? 'rejected' : decision === 'approve_credit' ? 'credit' : 'refund'

    await db.updateTable('order_issues').set({
      approved_cents: amount,
      resolution_type: nextRes,
      status: nextStatus,
      resolved_at: decision === 'approve_refund' ? null : new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as never).where('id', '=', issueId).execute()

    if (decision === 'approve_credit' && amount > 0) {
      await db.insertInto('store_credits').values({
        uuid: crypto.randomUUID(),
        customer_id: Number(row.customer_id),
        business_id: null,
        amount_cents: amount,
        currency: String(order?.currency ?? 'usd'),
        reason: `Order #${row.order_id} approved issue credit`,
        order_id: Number(row.order_id),
      } as never).executeTakeFirst()
      await recordSupportCreditLedger(
        { uuid: String(row.uuid), order_id: Number(row.order_id), approved_cents: amount, tax_refund_cents: Number(row.tax_refund_cents ?? 0), fault_party: String(row.fault_party) },
        { business_id: Number(order.business_id), currency: String(order.currency ?? 'usd') },
      )
      await reconcileRefundedRewards(Number(row.order_id))
    }
    else if (decision === 'approve_refund')
      await enqueueIssueRefund(issueId)

    const updated = await db.selectFrom('order_issues').where('id', '=', issueId).selectAll().executeTakeFirst() as Record<string, unknown>
    return { ok: true as const, issue: shapeIssue(updated) }
  }, sqliteWriteOptions())
}
