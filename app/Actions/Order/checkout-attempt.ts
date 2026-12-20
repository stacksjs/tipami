import type { PlaceOrderInput, PlacedOrder } from './place'
import { createHash } from 'node:crypto'
import { db, parseSqlDateTime, sqlDateTime, sqliteWriteOptions } from '@stacksjs/database'
import type { OrderPaymentProgress } from '../Payment/checkout'
import { orderPaymentProgress } from '../Payment/checkout'
import { t } from '../Locale/translate'
import { customerIdsForBuyer } from '../Visitor/identity'
import { placementAttempt } from './placement-attempt'

/**
 * A checkout attempt: one submitted order, from the buyer pressing "Place
 * order" until nothing more is owed on it.
 *
 * The client names the attempt with its placement key before it sends
 * anything, so it can always ask about it again: after a lost response, a
 * browser payment return, an app restart. One server-side record answers,
 * and no client keeps its own copy of where checkout stands.
 *
 * What is stored (`checkout_attempts.status`) is only the placement half:
 *
 *     POST /api/orders ──▶ created ──▶ placed     (same transaction as the order)
 *                            │
 *                            └──────▶ failed     (placement refused it, or threw)
 *
 * A later POST with the same key and the same buyer may start a `failed`
 * attempt again (a basket corrected after a refusal keeps its key), and so may
 * a `created` one the server stopped answering for (see STALE_AFTER_MS).
 *
 * What a client reads (`state`) adds the payment half, derived on each read
 * from the order and its Stripe intent, so it can never drift from them:
 *
 *     created                     sent, still being written
 *     failed                      not placed; `failure` says why, nothing was charged
 *     order_placed                placed, payment not started
 *     payment_intent_created      Stripe intent exists, waiting for a method (or declined)
 *     awaiting_payment_action     3-D Secure or a bank redirect is open
 *     payment_processing          a debit is clearing
 *     succeeded                   nothing more to pay: track the order
 *     cancelled                   the order was cancelled, refunded or expired unpaid
 *
 *     created ─▶ order_placed ─▶ payment_intent_created ⇄ awaiting_payment_action
 *        │             │                    │                       │
 *        ▼             ▼                    ▼                       ▼
 *      failed      succeeded ◀──────── payment_processing ◀─────────┘
 *                      (any placed state can also end in cancelled)
 *
 * An order that takes no card (a table's round, a wallet-covered order,
 * checkout without Stripe) goes straight from created to succeeded.
 *
 * Only the buyer who created an attempt can read it. Anyone else, and any
 * key that was never sent, gets the same 404.
 */

export type CheckoutAttemptState = 'created' | 'failed' | 'order_placed' | 'payment_intent_created'
  | 'awaiting_payment_action' | 'payment_processing' | 'succeeded' | 'cancelled'

export type CheckoutAttemptReceipt = Pick<PlacedOrder, 'orderId' | 'trackingToken' | 'fulfilment' | 'pricing' | 'scheduledFor' | 'timeZone' | 'currency' | 'walletPaymentExpiresAt'>

export interface CheckoutAttemptView {
  state: CheckoutAttemptState
  /** Present once the order exists. */
  receipt: CheckoutAttemptReceipt | null
  /** Present when `state` is `failed`. */
  failure: { code: string, message: string } | null
}

type Buyer = Pick<PlaceOrderInput, 'visitorToken' | 'userId'>

/**
 * How long a `created` attempt may go unanswered before it is reported as
 * failed. Far past any request: the client gives up on a reply after 20
 * seconds, and the write transaction cannot outlive the request.
 */
export const STALE_AFTER_MS = 2 * 60_000

export function checkoutAttemptKeyHash(key: string): string {
  return createHash('sha256').update(`tipami:checkout-attempt:${key}`).digest('hex')
}

function stale(updatedAt: unknown, createdAt: unknown, now: number): boolean {
  const at = parseSqlDateTime(updatedAt ?? createdAt)
  return !at || now - at.getTime() > STALE_AFTER_MS
}

/**
 * Record that a keyed placement has started, before its write transaction.
 *
 * `conflict` when the key is somebody else's, or is still in flight for a
 * different basket. A `placed` attempt is left for placement to replay or
 * refuse, exactly as it did before attempts were recorded.
 */
export async function beginCheckoutAttempt(key: string, buyer: Buyer, customerId: number, fingerprint: string, now = Date.now()): Promise<'started' | 'placed' | 'conflict'> {
  const keyHash = checkoutAttemptKeyHash(key)
  const owners = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  return await db.transaction(async () => {
    const row = await db.selectFrom('checkout_attempts').where('key_hash', '=', keyHash)
      .select(['id', 'customer_id', 'status', 'request_fingerprint', 'created_at', 'updated_at'])
      .executeTakeFirst()
    if (!row) {
      await db.insertInto('checkout_attempts').values({
        key_hash: keyHash, customer_id: customerId, request_fingerprint: fingerprint, status: 'created',
        created_at: sqlDateTime(new Date(now)), updated_at: sqlDateTime(new Date(now)),
      }).execute()
      return 'started'
    }
    if (!owners.includes(Number(row.customer_id)))
      return 'conflict'
    if (row.status === 'placed')
      return 'placed'
    if (row.status === 'created' && row.request_fingerprint !== fingerprint && !stale(row.updated_at, row.created_at, now))
      return 'conflict'
    await db.updateTable('checkout_attempts').set({
      request_fingerprint: fingerprint, status: 'created', failure_code: null, failure_reason: null, updated_at: sqlDateTime(new Date(now)),
    }).where('id', '=', Number(row.id)).execute()
    return 'started'
  }, sqliteWriteOptions())
}

/** Call from the order's own write transaction, beside savePlacementAttempt. */
export async function settleCheckoutAttempt(key: string, customerId: number, fingerprint: string, orderId: number): Promise<void> {
  const keyHash = checkoutAttemptKeyHash(key)
  const values = { status: 'placed' as const, order_id: orderId, request_fingerprint: fingerprint, failure_code: null, failure_reason: null, updated_at: sqlDateTime() }
  const row = await db.selectFrom('checkout_attempts').where('key_hash', '=', keyHash).select('id').executeTakeFirst()
  if (row)
    await db.updateTable('checkout_attempts').set(values).where('id', '=', Number(row.id)).execute()
  else
    await db.insertInto('checkout_attempts').values({ ...values, key_hash: keyHash, customer_id: customerId, created_at: sqlDateTime() }).execute()
}

/**
 * Placement refused, or threw before it committed: nothing was written but
 * this. Only the submission that began the attempt can fail it, so a newer
 * retry of the same key is never marked failed by an older one.
 */
export async function failCheckoutAttempt(key: string, fingerprint: string, code: string, reason: string): Promise<void> {
  await db.updateTable('checkout_attempts')
    .set({ status: 'failed', failure_code: code.slice(0, 64), failure_reason: reason.slice(0, 1000), updated_at: sqlDateTime() })
    .where('key_hash', '=', checkoutAttemptKeyHash(key))
    .where('status', '=', 'created')
    .where('request_fingerprint', '=', fingerprint)
    .execute()
}

const UNPAID_STATES = {
  none: 'order_placed',
  requires_payment_method: 'payment_intent_created',
  requires_action: 'awaiting_payment_action',
  processing: 'payment_processing',
} as const satisfies Record<Extract<OrderPaymentProgress, { state: 'unpaid' }>['intent'], CheckoutAttemptState>

function receiptOf(order: PlacedOrder): CheckoutAttemptReceipt {
  const { orderId, trackingToken, fulfilment, pricing, scheduledFor, timeZone, currency, walletPaymentExpiresAt } = order
  return { orderId, trackingToken, fulfilment, pricing, scheduledFor, timeZone, currency, walletPaymentExpiresAt }
}

/**
 * The attempt as its buyer sees it, or null for a key that is unknown or
 * not theirs. Reading reconciles an existing Stripe intent, the same as the
 * payment hand-off does, so a payment that went through while the app was
 * away is counted here.
 */
export async function readCheckoutAttempt(
  key: string,
  buyer: Buyer,
  loadProvider?: Parameters<typeof orderPaymentProgress>[2],
  now = Date.now(),
): Promise<CheckoutAttemptView | null> {
  // The order's own idempotency record holds the receipt and checks the
  // owner. It also answers for orders placed before attempts were recorded.
  const placed = await placementAttempt(key, buyer)
  if (!placed || placed === 'conflict') {
    const row = await db.selectFrom('checkout_attempts').where('key_hash', '=', checkoutAttemptKeyHash(key))
      .select(['customer_id', 'status', 'failure_code', 'failure_reason', 'created_at', 'updated_at'])
      .executeTakeFirst()
    if (!row || row.status === 'placed' || placed === 'conflict')
      return null
    const owners = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
    if (!owners.includes(Number(row.customer_id)))
      return null
    if (row.status === 'failed')
      return { state: 'failed', receipt: null, failure: { code: String(row.failure_code ?? 'placement_failed'), message: String(row.failure_reason ?? t('checkout.could_not_place')) } }
    return stale(row.updated_at, row.created_at, now)
      ? { state: 'failed', receipt: null, failure: { code: 'attempt_interrupted', message: t('checkout.attempt_interrupted') } }
      : { state: 'created', receipt: null, failure: null }
  }

  const progress = await orderPaymentProgress(placed.orderId, { visitorToken: String(buyer.visitorToken ?? ''), userId: buyer.userId ?? null }, loadProvider)
  if (!progress)
    return null
  const state: CheckoutAttemptState = progress.state === 'unpaid'
    ? UNPAID_STATES[progress.intent]
    : progress.state === 'settled' ? 'succeeded' : 'cancelled'
  return { state, receipt: receiptOf(placed), failure: null }
}
