import type { Stripe } from '@stacksjs/payments'
import { log } from '@stacksjs/logging'
import { settleAdjustmentEvent } from '../Order/adjustments'
import { recheckSupportRefundFromWebhook, recordSupportRefundFailure } from '../Order/issue-refund'
import { recheckCancellationRefundFromWebhook, recordCancellationRefundFailure } from '../Order/refund'
import { settleOrderPaymentEvent } from './checkout'
import { orderStripeWebhookSecret } from './order-connect'
import { recordReversalEvent } from './reversals'
import { ignoredStripeEvent } from './stripe-mode'

export async function receiveOrderPaymentWebhook(
  request: Request,
  settle = settleOrderPaymentEvent,
  settleChange = settleAdjustmentEvent,
): Promise<Response> {
  const secret = orderStripeWebhookSecret()
  if (!secret)
    return Response.json({ ok: false }, { status: 503 })

  const signature = request.headers.get('stripe-signature')
  if (!signature)
    return Response.json({ ok: false }, { status: 400 })

  const { stripe } = await import('@stacksjs/payments')
  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(await request.text(), signature, secret)
  }
  catch (error) {
    // Never log the payload: an unverified body is untrusted.
    log.warn('Rejected an order payment webhook whose Stripe signature did not verify', { reason: error instanceof Error ? error.message : String(error) })
    return Response.json({ ok: false }, { status: 400 })
  }

  if (ignoredStripeEvent(event, 'order'))
    return Response.json({ ok: true })

  /*
   * Two kinds of payment arrive here, and each is settled as what it says it
   * is. A change made to an order after it was paid is charged on its own and
   * names that change in its metadata; an order's own payment never does. One
   * must not be mistaken for the other: the first would be checked against the
   * wrong amount, and the second would apply a change nobody paid for.
   */
  const settleEvent = (intentId: string, metadata: Stripe.Metadata) => metadata.orderAdjustment
    ? settleChange(intentId, metadata)
    : settle(intentId, metadata)

  try {
    let reconciled = true
    await recordReversalEvent(event)
    if (event.type === 'payment_intent.succeeded'
      || event.type === 'payment_intent.canceled'
      || event.type === 'payment_intent.processing'
      || event.type === 'payment_intent.payment_failed') {
      const intent = event.data.object
      // Adjustments only settle on payment_intent.succeeded; canceled/processing/failed adjustment events do not apply changes.
      reconciled = event.type !== 'payment_intent.succeeded' && intent.metadata.orderAdjustment
        ? true
        : await settleEvent(intent.id, intent.metadata)
    }
    else if (event.type === 'charge.updated') {
      const charge = event.data.object
      const intentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id
      if (intentId && !charge.metadata.orderAdjustment)
        reconciled = await settle(intentId, charge.metadata)
    }
    else if (event.type === 'refund.failed'
      || event.type === 'refund.updated'
      || (event.type as string) === 'charge.refund.updated') {
      const refund = event.data.object as Stripe.Refund
      if (refund.status === 'failed')
        reconciled = await recordSupportRefundFailure(refund) && await recordCancellationRefundFailure(refund)
      else if (refund.status === 'succeeded')
        reconciled = await recheckSupportRefundFromWebhook(refund) && await recheckCancellationRefundFromWebhook(refund)
    }
    return Response.json({ ok: reconciled }, { status: reconciled ? 200 : 503 })
  }
  catch (error) {
    log.error('Order payment webhook settlement failed', { eventId: event.id, eventType: event.type, error })
    return Response.json({ ok: false }, { status: 503 })
  }
}
