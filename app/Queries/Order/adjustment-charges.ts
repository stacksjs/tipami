import { sql } from '@stacksjs/database/runtime'

/** The order's own cash charge, over a query whose order row is named `orders`. */
export const originalOrderCashCents = sql`
  orders.total_amount - orders.checkout_wallet_cents - COALESCE((
    SELECT SUM(change.amount_cents) FROM order_adjustments AS change
    WHERE change.order_id = orders.id AND change.status = 'applied' AND change.payment_reference <> ''
  ), 0)
`
