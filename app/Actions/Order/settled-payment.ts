import { db } from '@stacksjs/database/runtime'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'

/**
 * SQL predicate over `orders`: the buyer has actually paid for this order.
 *
 * Self-serve refunds, issue credits and substitution credits give money back,
 * so they need money to have come in first. An order is settled when none of
 * its checkout tender is still waiting (`unconfirmedOrderPayment`) and some
 * tender really arrived:
 *
 * - a card or bank payment the provider confirmed, or
 * - Tipami credit captured for the whole total, or
 * - for a dine-in round, the table's tab closed with every share paid. A tab
 *   is the bill for every round on the table, so a round is paid when its tab
 *   is, and `tabs.status` only becomes `closed` from a verified share payment.
 *
 * An order recorded without a payment provider (no Stripe keys) has none of
 * these and is never settled, however far along its fulfilment is.
 */
export const settledOrderPayment = `
  (
    NOT COALESCE((${unconfirmedOrderPayment}), 0)
    AND (
      EXISTS (
        SELECT 1 FROM payments
        WHERE payments.order_id = orders.id
          AND payments.status IN ('succeeded', 'completed')
          AND lower(payments.currency) = lower(orders.currency)
      )
      OR (orders.checkout_wallet_cents > 0 AND orders.checkout_wallet_cents = orders.total_amount)
      OR (
        orders.order_type = 'DINE_IN' AND EXISTS (
          SELECT 1 FROM tabs
          WHERE tabs.id = orders.tab_id AND tabs.status = 'closed' AND tabs.paid_cents >= tabs.total_cents
        )
      )
    )
  )
`

/** Whether the order's buyer has paid for it: see `settledOrderPayment`. */
export async function orderPaymentSettled(orderId: number): Promise<boolean> {
  const [row] = await db.unsafe(`SELECT ${settledOrderPayment} AS settled FROM orders WHERE orders.id = ?`, [orderId])
    .execute() as Array<{ settled: number | null }>
  return Number(row?.settled ?? 0) === 1
}
