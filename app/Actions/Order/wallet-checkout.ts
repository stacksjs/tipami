import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { settleOrderPaymentEvent } from '../Payment/checkout'
import { orderConnectPayment } from '../Payment/order-connect'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'
import { recordOrderCancellation } from './cancel'
import { recheckProcessingCheckout } from './payment-deadline'
import { publishTrackingChange } from './tracking-stream'

async function expiredCheckout(orderId: number, now: number) {
  const [order] = await db.unsafe(`
    SELECT orders.id, orders.uuid
    FROM orders
    WHERE orders.id = ? AND orders.status = 'PENDING'
      AND orders.checkout_wallet_expires_at <= ?
      AND (${unconfirmedOrderPayment})
  `, [orderId, now]).execute() as Array<{ id: number, uuid: string }>
  return order
}

async function checkoutIntent(orderId: number) {
  return await db.selectFrom('payments').where('order_id', '=', orderId)
    .where('payment_provider', '=', 'stripe').select(['transaction_id', 'status']).executeTakeFirst()
}

/** Check Stripe before closing an abandoned basket that already opened payment. */
export async function expireWalletCheckout(orderId: number, now = Date.now(), settle = settleOrderPaymentEvent): Promise<boolean> {
  const order = await expiredCheckout(orderId, now)
  if (!order)
    return false

  const payment = await checkoutIntent(order.id)
  // Named as Stripe holds it: a payment that goes to the restaurant's own
  // account is only recognised, and so only checked, with its plan.
  const plan = await orderConnectPayment(order.id)
  const named = { orderId: String(order.id), orderUuid: order.uuid, ...(plan ? { tipamiConnectOrder: plan.uuid } : {}) }
  if (payment && (typeof payment.transaction_id !== 'string' || !/^pi_[a-z0-9]+$/i.test(payment.transaction_id)
    || !await settle(payment.transaction_id, named)))
    throw new Error('Could not verify the payment before expiring the wallet checkout.')

  const cancelled = await db.transaction(async () => {
    if (!await expiredCheckout(order.id, now))
      return false
    const current = await checkoutIntent(order.id)
    if (current?.transaction_id !== payment?.transaction_id)
      throw new Error('The Stripe intent changed while expiring the wallet checkout.')
    // The buyer did pay in time: a bank debit takes days to clear, and is not theirs to hurry.
    if (current?.status === 'processing') {
      await recheckProcessingCheckout(order.id)
      return false
    }
    await recordOrderCancellation(order.id, null, null, 'checkout')
    return true
  }, sqliteWriteOptions())
  if (cancelled)
    await publishTrackingChange(orderId)
  return cancelled
}

/**
 * Close the overdue checkouts whose own job never ran or gave up. The five
 * minutes leave that job, and its first retries, to do it. Picked at random,
 * so a few that keep failing cannot hold up the rest.
 */
export async function expireOverdueCheckouts(now = Date.now(), settle = settleOrderPaymentEvent): Promise<{ expired: number, unresolved: number }> {
  const overdue = await db.unsafe(`
    SELECT orders.id FROM orders
    WHERE orders.status = 'PENDING' AND orders.checkout_wallet_expires_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM payments WHERE payments.order_id = orders.id AND payments.payment_provider = 'stripe' AND payments.status = 'processing'
      )
      AND (${unconfirmedOrderPayment})
    ORDER BY RANDOM() LIMIT 20
  `, [now - 5 * 60_000]).execute() as Array<{ id: number }>
  let expired = 0
  let unresolved = 0
  for (const { id } of overdue) {
    try {
      if (await expireWalletCheckout(id, now, settle))
        expired++
    }
    catch (error) {
      unresolved++
      log.warn('An overdue checkout could not be closed', { orderId: id, error })
    }
  }
  return { expired, unresolved }
}
