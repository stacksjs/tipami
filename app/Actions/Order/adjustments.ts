import type { AdjustmentProvider } from '../Payment/adjustment-charge'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { stripeAdjustments } from '../Payment/adjustment-charge'
import { publishTrackingChange } from './tracking-stream'
import type { AdjustmentQuote, AdjustmentRow, Buyer, PublicAdjustment, Refusal } from './adjustment-subject'
import { allowed, buyerSubject } from './adjustment-subject'
import type { Considered } from './adjustment-pricing'
import { consider, quoteOf } from './adjustment-pricing'
import type { Requested } from './adjustment-apply'
import { amendThenApply, apply, orderIdFor, publicAdjustment, record } from './adjustment-apply'

/**
 * Changing an order after it was placed.
 *
 * A larger tip, a switch to priority, something added, another address. Each
 * moves the total, and three things have to stay true while it does:
 *
 *   1. Every cent the customer is charged has an owner in the ledger.
 *   2. The order's columns, its ledger rows and its payment agree.
 *   3. A price comes from the database and from `priceOrder`, never from the
 *      request and never from arithmetic done here.
 *
 * So a change is never a number added to a total. The whole order is priced
 * again as it stands, which has to reproduce exactly what was stored or the
 * order is left alone; then it is priced once more with the change, and the
 * difference between the two is what the change costs. The ledger receives
 * that difference as new rows, share by share. Nothing already written is
 * edited: a ledger that can be rewritten is a ledger nobody can audit.
 *
 * Who pays, and when:
 *
 *   - An order nobody has paid for yet is simply changed. Its one payment is
 *     then for the new total, and if a payment was already being set up, its
 *     amount is moved with the provider before anything is written here.
 *   - An order that has been paid cannot have its payment edited. The
 *     difference is a charge of its own, recorded as pending, and the change
 *     is applied only once the provider confirms that charge was paid.
 *
 * Where the restaurant is paid through its own Stripe account:
 *
 *   - Unpaid, the destination charge has not been made, so its allocation
 *     (`order_connect_payments`) moves with the order and the payment's amount
 *     and application fee are moved to match.
 *   - Paid, the restaurant's share has already been transferred, once, by a
 *     charge that cannot be widened. A change's own charge is an ordinary
 *     platform charge with no destination, which is right for everything the
 *     platform holds anyway: the courier's fee and tip, the service fee, and
 *     tax where it is added on top. So a tip is always possible, and priority
 *     or another address are possible where they leave the restaurant's share
 *     alone. Anything that would move that share is refused, in words: food
 *     added to the order, and, where tax sits inside the menu price, a change
 *     to the tax carved out of it. Charging the buyer for food and holding the
 *     restaurant's part here would be money owed with no transfer to carry it.
 */

/** `POST .../adjustments/quote`: what a change would cost. Nothing is written. */
export async function quoteAdjustment(token: string, buyer: Buyer, body: any, now = new Date()): Promise<{ ok: true, quote: AdjustmentQuote } | Refusal> {
  const considered = await consider(token, buyer, body, now)
  return considered.ok ? { ok: true, quote: quoteOf(considered.subject, considered.change, considered.priced, now) } : considered
}

/**
 * `POST .../adjustments`: make a change.
 *
 * Applied at once when nobody has paid for the order yet, or when it costs
 * nothing. Otherwise recorded as pending, to be applied when its charge is paid.
 */
export async function requestAdjustment(
  token: string,
  buyer: Buyer,
  body: any,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
  now = new Date(),
): Promise<Requested> {
  const uuid = crypto.randomUUID()

  // Decided and written in one transaction wherever no provider is involved,
  // so two changes pressed at once are each priced against a settled order.
  const first = await db.transaction(async (): Promise<Requested | { ok: 'provider', considered: Extract<Considered, { ok: true }> }> => {
    const considered = await consider(token, buyer, body, now)
    if (!considered.ok)
      return considered

    const { subject, change, priced } = considered
    const difference = priced.next.totalCents - priced.base.totalCents
    const quote = quoteOf(subject, change, priced, now)

    if (subject.payment.state === 'intent')
      return { ok: 'provider', considered }

    if (subject.payment.state === 'paid' && difference > 0) {
      await record(Number(subject.order.id), uuid, change, priced, 'pending')
      return { ok: true, adjustment: publicAdjustment(uuid, change, priced, 'pending'), quote }
    }

    await apply(subject, priced, change, uuid)
    await record(Number(subject.order.id), uuid, change, priced, 'applied')
    return { ok: true, adjustment: publicAdjustment(uuid, change, priced, 'applied'), quote }
  }, sqliteWriteOptions())

  if (first.ok !== 'provider') {
    if (first.ok && first.adjustment.status === 'applied')
      await publishTrackingChange(await orderIdFor(token))
    return first
  }

  return await amendThenApply(token, buyer, body, uuid, first.considered, loadProvider, now)
}

export async function listAdjustments(token: string, buyer: Buyer, now = new Date()) {
  const subject = await buyerSubject(token, buyer)
  if (!subject)
    return null

  const rows = await db.selectFrom('order_adjustments').where('order_id', '=', Number(subject.order.id))
    .where('status', 'in', ['pending', 'paid', 'applied']).orderBy('id').selectAll().execute() as unknown as AdjustmentRow[]

  return {
    changes: allowed(subject, now),
    paid: subject.payment.state === 'paid',
    tipCents: Number(subject.order.tip_amount ?? 0),
    // What a percentage of a tip is a percentage of: the food, as at checkout.
    subtotalCents: Number(subject.order.subtotal_cents ?? 0),
    totalCents: Number(subject.order.total_amount ?? 0),
    currency: String(subject.order.currency ?? 'usd'),
    // Which market's addresses can be delivered to, for the address sheet.
    market: String(subject.market?.slug ?? ''),
    adjustments: rows.map(row => ({
      id: row.uuid,
      kind: row.kind,
      amountCents: row.amount_cents,
      status: row.status,
      needsPayment: row.status === 'pending',
    } satisfies PublicAdjustment)),
  }
}

export type { AdjustmentKind, AdjustmentQuote, AllowedChanges, Buyer, ChangePayer, PublicAdjustment, Refusal } from './adjustment-subject'
export { NO_CHANGES, trackingChangesFor } from './adjustment-subject'
export { confirmAdjustment, nativeAdjustmentGrant, payAdjustment, settleAdjustment, settleAdjustmentEvent } from './adjustment-payment'
