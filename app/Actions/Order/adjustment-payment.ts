import type { AdjustmentIntent, AdjustmentProvider } from '../Payment/adjustment-charge'
import type { NativePaymentGrant, PaymentSetup } from '../Payment/checkout'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { t } from '../Locale/translate'
import { stripeAdjustments } from '../Payment/adjustment-charge'
import { MIN_STRIPE_CHARGE_CENTS } from '../Payment/sandbox'
import { publishTrackingChange } from './tracking-stream'
import { isExpectedStripeMode } from '../Payment/stripe-mode'
import { reportProviderFailure } from '../Payment/provider-error'
import type { AdjustmentRow, Buyer, ChangePayer, Refusal } from './adjustment-subject'
import { allowed, buyerSubject, refuse, subjectById } from './adjustment-subject'
import { UNPAID, apply } from './adjustment-apply'
import { merchantShare, price, readChange } from './adjustment-pricing'

/**
 * Paying for a change to an order that was already paid: its own charge, set
 * up, confirmed and settled, and refunded if it can no longer apply. See
 * adjustments.ts.
 */

async function adjustmentRow(uuid: string): Promise<AdjustmentRow | undefined> {
  if (!/^[\da-f-]{36}$/i.test(uuid))
    return undefined
  return await db.selectFrom('order_adjustments').where('uuid', '=', uuid).selectAll().executeTakeFirst() as AdjustmentRow | undefined
}

function unavailable(reason: string, row: AdjustmentRow, currency: string): PaymentSetup {
  return { configured: false, publishableKey: '', reason, amountCents: row.amount_cents, currency }
}

/** Whether a provider's intent is this change's charge, for this order, for this amount, in the sandbox. */
function chargeMatches(intent: AdjustmentIntent, row: AdjustmentRow, order: Record<string, unknown>): boolean {
  return isExpectedStripeMode(intent)
    && intent.metadata.orderAdjustment === row.uuid
    && intent.metadata.orderId === String(order.id)
    && intent.metadata.orderUuid === String(order.uuid)
    && intent.amount === row.amount_cents
    && intent.currency === String(order.currency ?? '').toLowerCase()
    // A change's charge is the platform's own: the tip and the courier's fee
    // are held here like the rest of the courier's share, never sent on.
    && !intent.transfer_data?.destination && !intent.application_fee_amount
    && (intent.status !== 'succeeded' || intent.amount_received === row.amount_cents)
}

/** `POST .../adjustments/{id}/pay`: the payment form for a pending change, or the news that it is paid. */
export async function payAdjustment(
  token: string,
  buyer: ChangePayer,
  uuid: string,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
  now = new Date(),
): Promise<PaymentSetup | null> {
  const subject = await buyerSubject(token, buyer)
  const row = subject && await adjustmentRow(uuid)
  if (!subject || !row || row.order_id !== Number(subject.order.id))
    return null

  const { order } = subject
  const currency = String(order.currency ?? 'usd')
  if (row.status === 'applied')
    return { configured: false, publishableKey: '', paid: true, amountCents: row.amount_cents, currency }
  // Void with a charge behind it means the charge was given back, and the
  // buyer who paid it is owed that sentence and not a vaguer one.
  if (row.status === 'void' && row.payment_reference)
    return unavailable(t('order_changes.refunded'), row, currency)
  if (row.status === 'void' || row.amount_cents < MIN_STRIPE_CHARGE_CENTS)
    return unavailable(t('order_changes.no_longer_possible'), row, currency)

  const payable = subject.payment.state === 'paid' && allowed(subject, now)[row.kind]
  if (!row.payment_reference && !payable)
    return unavailable(t('order_changes.no_longer_possible'), row, currency)

  const provider = await loadProvider()
  if ('reason' in provider)
    return unavailable(provider.reason, row, currency)

  let intent: AdjustmentIntent
  try {
    intent = row.payment_reference
      ? await provider.retrieve(row.payment_reference)
      : await provider.charge({ uuid: row.uuid, amountCents: row.amount_cents, currency, orderId: Number(order.id), orderUuid: String(order.uuid) })
  }
  catch (error) {
    reportProviderFailure('Could not prepare the charge for an order change', error, { adjustmentId: row.id, orderId: row.order_id, intentId: row.payment_reference || null })
    return unavailable(t('order_changes.provider_unavailable'), row, currency)
  }

  if ((row.payment_reference && intent.id !== row.payment_reference) || !chargeMatches(intent, row, order))
    return unavailable(t('order_changes.payment_mismatch'), row, currency)

  // Kept even if the page closes while the provider answers, so a charge that
  // was started can always be found again and settled or given back.
  if (!row.payment_reference) {
    await db.updateTable('order_adjustments').set({ payment_reference: intent.id } as never)
      .where('id', '=', row.id).where('payment_reference', '=', '').execute()
  }

  if (intent.status === 'succeeded') {
    const settled = await settleAdjustment(row.uuid, loadProvider, now)
    return settled.ok
      ? { configured: false, publishableKey: '', paid: true, amountCents: row.amount_cents, currency }
      : unavailable(settled.reason, row, currency)
  }

  if (!payable)
    return unavailable(t('order_changes.no_longer_possible'), row, currency)

  if (!intent.client_secret || !UNPAID.includes(intent.status))
    return unavailable(intent.status === 'processing' ? t('order_changes.processing') : t('order_changes.no_longer_possible'), row, currency)

  return { configured: true, publishableKey: provider.publishableKey, clientSecret: intent.client_secret, amountCents: row.amount_cents, currency }
}

/** `POST .../adjustments/{id}/confirm`: the buyer's page says the charge went through. The provider is asked. */
export async function confirmAdjustment(
  token: string,
  buyer: ChangePayer,
  uuid: string,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
  now = new Date(),
): Promise<{ ok: true } | Refusal> {
  const subject = await buyerSubject(token, buyer)
  const row = subject && await adjustmentRow(uuid)
  if (!subject || !row || row.order_id !== Number(subject.order.id))
    return refuse(404, t('order_changes.missing'))

  return await settleAdjustment(uuid, loadProvider, now)
}

/**
 * Apply a change whose charge the provider says was paid.
 *
 * Reached from the buyer's page and from the provider's webhook, in either
 * order and any number of times: a change is applied once. The page's word is
 * never taken for it. The intent is read back from the provider and has to be
 * this change's, for this amount, and succeeded.
 *
 * If the order has moved on so that the change can no longer be made (the
 * kitchen started, a courier picked it up), the charge is given back and the
 * change is void. Money for something that did not happen is not kept.
 */
export async function settleAdjustment(
  uuid: string,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
  now = new Date(),
): Promise<{ ok: true } | Refusal> {
  const row = await adjustmentRow(uuid)
  if (!row)
    return refuse(404, t('order_changes.missing'))
  if (row.status === 'applied')
    return { ok: true }
  if (!row.payment_reference)
    return refuse(422, t('order_changes.not_paid'))

  const provider = await loadProvider()
  if ('reason' in provider)
    return refuse(422, provider.reason)

  const order = await db.selectFrom('orders').where('id', '=', row.order_id).selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!order)
    return refuse(404, t('order_changes.missing'))

  let intent: AdjustmentIntent
  try {
    intent = await provider.retrieve(row.payment_reference)
  }
  catch (error) {
    reportProviderFailure('Could not confirm the charge for an order change', error, { adjustmentId: row.id, orderId: row.order_id, intentId: row.payment_reference })
    return refuse(502, t('order_changes.provider_unavailable'))
  }

  if (intent.id !== row.payment_reference || !chargeMatches(intent, row, order))
    return refuse(422, t('order_changes.payment_mismatch'))
  if (intent.status !== 'succeeded')
    return refuse(422, t('order_changes.not_paid'))

  const outcome = await db.transaction(async (): Promise<'applied' | 'refund'> => {
    const current = await adjustmentRow(uuid)
    if (!current || current.status === 'applied')
      return 'applied'
    if (current.status === 'void')
      return 'refund'
    if (current.status === 'pending')
      await db.updateTable('order_adjustments').set({ status: 'paid' } as never).where('id', '=', current.id).execute()

    const subject = await subjectById(current.order_id)
    const change = readChange(JSON.parse(current.payload || '{}').change)
    if (!subject || !change || subject.payment.state !== 'paid' || !allowed(subject, now, true)[change.kind])
      return 'refund'

    const priced = await price(subject, change, null, now)
    // Charged for one difference and owed another is not a change to apply:
    // the menu, the fee or the order moved between the quote and the payment.
    if (!priced.ok || priced.next.totalCents - priced.base.totalCents !== current.amount_cents
      || (subject.plan && merchantShare(priced.next) !== merchantShare(priced.base)))
      return 'refund'

    await apply(subject, priced, change, current.uuid)
    await db.updateTable('order_adjustments').set({ status: 'applied' } as never).where('id', '=', current.id).execute()
    return 'applied'
  }, sqliteWriteOptions())

  if (outcome === 'applied') {
    await publishTrackingChange(row.order_id)
    return { ok: true }
  }

  // Said to be given back only once the provider has the refund in hand. Until
  // then the answer is one a webhook retries on, so a refund that failed once
  // is asked for again and not left as money held for nothing.
  return await refundUnapplied(row, provider)
    ? refuse(409, t('order_changes.refunded'))
    : refuse(502, t('order_changes.refund_pending'))
}

/**
 * Give back a charge whose change could not be made, and mark the change void
 * once the provider has it in hand. Answers whether it does.
 */
async function refundUnapplied(row: AdjustmentRow, provider: AdjustmentProvider): Promise<boolean> {
  try {
    const refund = await provider.refund(row.payment_reference, row.amount_cents, row.uuid)
    if (refund.amount !== row.amount_cents || (refund.status !== 'succeeded' && refund.status !== 'pending'))
      return false

    const payload = { ...JSON.parse(row.payload || '{}'), refund: { id: refund.id, cents: refund.amount } }
    await db.updateTable('order_adjustments').set({ status: 'void', payload: JSON.stringify(payload) } as never)
      .where('id', '=', row.id).where('status', 'in', ['paid', 'pending', 'void']).execute()
    return true
  }
  catch (error) {
    // Left as paid: the next confirmation, or the webhook's next delivery,
    // comes through here again and tries once more.
    reportProviderFailure('Could not refund the charge for an order change that was not applied', error, { adjustmentId: row.id, orderId: row.order_id, intentId: row.payment_reference })
    return false
  }
}

/**
 * For the payment webhook: a signed event about a change's charge.
 *
 * Returns whether the event is dealt with. An event is only a reason to look:
 * `settleAdjustment` reads the charge back from the provider before anything
 * is applied.
 */
export async function settleAdjustmentEvent(
  intentId: string,
  metadata: Record<string, string>,
  loadProvider: () => Promise<AdjustmentProvider | { reason: string }> = stripeAdjustments,
): Promise<boolean> {
  const row = await adjustmentRow(String(metadata.orderAdjustment ?? ''))
  if (!row || !/^pi_\w+$/.test(intentId))
    return true
  // The reference is written when the charge is created. An event for an
  // intent this change does not know is not this change's.
  if (row.payment_reference && row.payment_reference !== intentId)
    return true
  if (!row.payment_reference) {
    await db.updateTable('order_adjustments').set({ payment_reference: intentId } as never)
      .where('id', '=', row.id).where('payment_reference', '=', '').execute()
  }

  const settled = await settleAdjustment(row.uuid, loadProvider)
  // Refunded, or not this change's charge after all: nothing a retry would fix.
  return settled.ok || settled.status === 409 || settled.status === 404
}

/** `GET .../adjustments`: what was changed, what is waiting to be paid, and what can still be changed. */
/**
 * The signed link the app opens to pay for a change on a paid order, in the
 * same payment page as the order itself. Nothing is charged here.
 */
export async function nativeAdjustmentGrant(token: string, buyer: Buyer, uuid: string): Promise<{ state: 'complete' } | { state: 'payment', grant: NativePaymentGrant } | null> {
  const subject = await buyerSubject(token, buyer)
  const row = subject && await adjustmentRow(uuid)
  if (!subject || !row || row.order_id !== Number(subject.order.id))
    return null
  if (row.status === 'applied')
    return { state: 'complete' }
  const { order } = subject
  return { state: 'payment', grant: { orderId: Number(order.id), customerId: Number(order.customer_id), uuid: String(order.uuid), trackingToken: token, changeId: uuid } }
}
