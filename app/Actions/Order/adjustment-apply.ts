import type { AdjustmentIntent, AdjustmentProvider } from '../Payment/adjustment-charge'
import type { Pricing } from './pricing'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { deliveryAddressLine } from '../Customer/delivery-destination'
import { t } from '../Locale/translate'
import { ledgerDescription } from '../Money/entry-description'
import { connectAllocation, connectFee } from '../Payment/order-connect'
import { firstEstimateMinutes } from './arrival-window'
import { orderLedgerShares } from './ledger-shares'
import { kitchenPrepMinutes } from './order-times'
import { writeLines } from './place'
import { publishTrackingChange } from './tracking-stream'
import { reportProviderFailure } from '../Payment/provider-error'
import type { AdjustmentQuote, Buyer, Change, Priced, PublicAdjustment, Refusal, Subject } from './adjustment-subject'
import { refuse } from './adjustment-subject'
import type { Considered } from './adjustment-pricing'
import { consider, quoteOf, storedChange } from './adjustment-pricing'

/**
 * Writing a change: the order's columns, lines, ledger rows and payment
 * allocation moved together, and the change recorded. See adjustments.ts.
 */

/* ------------------------------------------------------------- applying -- */

/**
 * Write a change: the order's own figures, anything added to it, and the
 * ledger rows for the difference. Always inside the caller's transaction.
 */
export async function apply(subject: Subject, priced: Priced, change: Change, uuid: string): Promise<void> {
  const { order, business, plan } = subject
  const { base, next } = priced
  const orderId = Number(order.id)
  const currency = String(order.currency ?? 'usd')

  await db.updateTable('orders').set({
    subtotal_cents: next.subtotalCents,
    discount_amount: next.discountCents,
    tax_amount: next.taxCents,
    delivery_fee: next.deliveryFeeCents,
    priority_fee_cents: next.priorityFeeCents,
    service_fee_cents: next.serviceFeeCents,
    membership_waived_cents: next.membershipSavingsCents,
    tip_amount: next.tipCents,
    total_amount: next.totalCents,
    ...(change.kind === 'priority'
      ? {
          delivery_speed: 'priority',
          estimated_delivery_time: String(firstEstimateMinutes(kitchenPrepMinutes(business), 'delivery', 'priority')),
        }
      : {}),
    ...(change.kind === 'address' && priced.address
      ? {
          delivery_address: deliveryAddressLine(priced.address),
          delivery_latitude: priced.address.latitude,
          delivery_longitude: priced.address.longitude,
          // The pins belonged to the door they were dropped on.
          dropoff_pin_latitude: null,
          dropoff_pin_longitude: null,
          delivery_pins: '{}',
        }
      : {}),
  } as never).where('id', '=', orderId).execute()

  if (priced.lines.length)
    await writeLines(orderId, priced.lines, priced.requested)

  // The courier's rows carry the courier once one has accepted, and nobody
  // until then. The difference goes to whoever holds the rest.
  const held = await db.selectFrom('ledger_entries').where('order_id', '=', orderId).where('party_type', '=', 'courier')
    .where('kind', 'in', ['delivery_fee', 'tip']).select(['party_id']).orderBy('id', 'desc').executeTakeFirst() as { party_id: number } | undefined
  const partyIds = { business: Number(business.id), platform: 0, tax: 0, courier: Number(held?.party_id ?? 0) }

  const before = new Map(orderLedgerShares(base).map(share => [share.key, share]))
  const after = new Map(orderLedgerShares(next).map(share => [share.key, share]))
  // Reprice unpaid orders against their actual withheld amounts. Older orders
  // assigned all inclusive tax to the merchant. Paid orders keep their
  // historical allocation and only record the change from the new price.
  const recordedTax = subject.payment.state !== 'paid' && base.taxMode === 'inclusive'
    ? await db.selectFrom('ledger_entries').where('order_id', '=', orderId)
        .where('kind', '=', 'tax_withheld').select(['description_key', 'amount_cents']).execute()
    : null
  const taxByKey = new Map<string, number>()
  for (const row of recordedTax ?? []) {
    const key = row.description_key ?? 'tax_inside'
    taxByKey.set(key, (taxByKey.get(key) ?? 0) + Number(row.amount_cents))
  }
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(key)
    const updated = after.get(key)
    const share = updated ?? previous!
    const previousCents = recordedTax && share.kind === 'tax_withheld'
      ? taxByKey.get(key) ?? 0
      : previous?.cents ?? 0
    const difference = (updated?.cents ?? 0) - previousCents
    if (difference === 0)
      continue

    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: share.partyType,
      party_id: partyIds[share.partyType],
      kind: share.kind,
      amount_cents: difference,
      currency,
      ...ledgerDescription(share.key),
      external_reference: `order-adjustment:${uuid}`,
    } as never).executeTakeFirst()
  }

  // The payment of an unpaid destination charge is split by this row. It moves
  // with the order, under the same test the order was placed under.
  if (plan && !plan.stripe_charge_id && subject.payment.state !== 'paid') {
    const allocation = connectAllocation(next, 0)
    if (!allocation)
      throw new Error('The changed order cannot be allocated to its Stripe destination.')
    await db.updateTable('order_connect_payments').set(allocation).where('id', '=', plan.id).execute()
  }

  if (subject.payment.state === 'intent')
    await db.updateTable('payments').set({ amount: next.totalCents }).where('id', '=', subject.payment.paymentId).execute()
}

export async function record(orderId: number, uuid: string, change: Change, priced: Priced, status: 'pending' | 'applied'): Promise<void> {
  await db.insertInto('order_adjustments').values({
    uuid,
    order_id: orderId,
    kind: change.kind,
    amount_cents: Math.max(0, priced.next.totalCents - priced.base.totalCents),
    payload: JSON.stringify({ change: storedChange(change, priced), differenceCents: priced.next.totalCents - priced.base.totalCents }),
    status,
    payment_reference: '',
  } as never).executeTakeFirst()
}

export function publicAdjustment(uuid: string, change: Change, priced: Priced, status: PublicAdjustment['status']): PublicAdjustment {
  return {
    id: uuid,
    kind: change.kind,
    amountCents: Math.max(0, priced.next.totalCents - priced.base.totalCents),
    status,
    needsPayment: status === 'pending',
  }
}

export type Requested = { ok: true, adjustment: PublicAdjustment, quote: AdjustmentQuote } | Refusal

export async function orderIdFor(token: string): Promise<number | null> {
  const order = await db.selectFrom('orders').where('tracking_token', '=', token).select(['id']).executeTakeFirst()
  return order ? Number(order.id) : null
}

export const UNPAID = ['requires_payment_method', 'requires_confirmation', 'requires_action']

/**
 * Change an unpaid order whose payment is already being set up.
 *
 * The payment's amount is moved with the provider first. Only if the provider
 * took the new amount is the order written, and if the order then turns out to
 * have moved underneath, the amount is put back. An intent for one amount and
 * an order for another is the one state this must never leave behind.
 */
export async function amendThenApply(
  token: string,
  buyer: Buyer,
  body: any,
  uuid: string,
  considered: Extract<Considered, { ok: true }>,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }>,
  now: Date,
): Promise<Requested> {
  const { subject, priced } = considered
  if (subject.payment.state !== 'intent')
    return refuse(409, t('order_changes.no_longer_possible'))

  const provider = await loadProvider()
  if ('reason' in provider)
    return refuse(422, provider.reason)

  const intentId = subject.payment.intentId
  const fee = (pricing: Pricing) => {
    if (!subject.plan)
      return undefined
    const allocation = connectAllocation(pricing, 0)
    return allocation ? connectFee({ ...subject.plan, ...allocation }) : null
  }
  const nextFee = fee(priced.next)
  if (nextFee === null)
    return refuse(409, t('order_changes.cannot_reprice'))

  let amended: AdjustmentIntent
  try {
    amended = await provider.amend(intentId, priced.next.totalCents, nextFee)
  }
  catch (error) {
    // Most often a payment that went through while the change was being typed.
    reportProviderFailure('Could not amend an unpaid order intent for a change', error, { adjustmentUuid: uuid, intentId })
    return refuse(409, t('order_changes.payment_moved'))
  }

  const putBack = async () => {
    try {
      await provider.amend(intentId, priced.base.totalCents, subject.plan ? connectFee(subject.plan) : undefined)
    }
    catch {
      // The checkout refuses an intent that does not match its order, so a
      // failure here stops a payment for the wrong amount; it cannot take one.
    }
  }

  if (amended.id !== intentId || amended.amount !== priced.next.totalCents || !UNPAID.includes(amended.status)) {
    await putBack()
    return refuse(409, t('order_changes.payment_moved'))
  }

  const result = await db.transaction(async (): Promise<Requested> => {
    const again = await consider(token, buyer, body, now)
    if (!again.ok)
      return again
    if (again.subject.payment.state !== 'intent' || again.subject.payment.intentId !== intentId
      || again.priced.base.totalCents !== priced.base.totalCents || again.priced.next.totalCents !== priced.next.totalCents)
      return refuse(409, t('order_changes.payment_moved'))

    await apply(again.subject, again.priced, again.change, uuid)
    await record(Number(again.subject.order.id), uuid, again.change, again.priced, 'applied')
    return {
      ok: true,
      adjustment: publicAdjustment(uuid, again.change, again.priced, 'applied'),
      quote: quoteOf(again.subject, again.change, again.priced, now),
    }
  }, sqliteWriteOptions()).catch((): Requested => refuse(409, t('order_changes.payment_moved')))

  if (!result.ok)
    await putBack()
  else
    await publishTrackingChange(Number(subject.order.id))
  return result
}
