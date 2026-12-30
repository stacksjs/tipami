import { orderDestinationPayment } from '../../Queries/Payment/destination-settlement'
import { settleOrderPaymentEvent } from './checkout'

export { pendingDestinationRows, pendingDestinationSettlements } from '../../Queries/Payment/destination-settlement'

async function capturedDestinationPayment(orderId: number) {
  const [payment] = await orderDestinationPayment(orderId)
  return payment
}

/** Reconcile the saved charge through the same verified path as Stripe's webhook. */
export async function recheckDestinationSettlement(
  orderId: number,
  settle = settleOrderPaymentEvent,
): Promise<'pending' | 'settled' | null> {
  const payment = await capturedDestinationPayment(orderId)
  if (!payment)
    return null
  if (payment.status !== 'processing')
    return 'settled'

  await settle(payment.intentId, {
    orderId: String(orderId),
    orderUuid: payment.orderUuid,
    tipamiConnectOrder: payment.planUuid,
  })
  const current = await capturedDestinationPayment(orderId)
  return current ? (current.status === 'processing' ? 'pending' : 'settled') : null
}
