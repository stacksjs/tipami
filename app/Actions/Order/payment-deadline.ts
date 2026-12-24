import { db } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { parseSqlDateTime } from '@stacksjs/database'

/**
 * How long an order may wait for its payment.
 *
 * Every order that has to be paid at checkout gets a deadline, kept in
 * `orders.checkout_wallet_expires_at` (named for the Tipami credit it was first
 * written for). Until then it holds its time, its promo code, credit and
 * stamps; after it, the order is cancelled and gives them back.
 */
const CHECKOUT_MS = 30 * 60_000

/** A bank debit is refused days after the buyer left, so they get a day to come back and pay another way. */
const REFUSED_DEBIT_MS = 24 * 60 * 60_000

/** While a bank debit clears, Stripe is asked about it this often. */
const PROCESSING_CHECK_SECONDS = 6 * 60 * 60

/** An order for a set time cannot be paid once that time has come. */
function noLaterThan(deadline: number, scheduledFor: unknown): number {
  const slot = scheduledFor ? parseSqlDateTime(scheduledFor)?.valueOf() : undefined
  return slot === undefined || Number.isNaN(slot) ? deadline : Math.min(deadline, slot)
}

export function checkoutDeadline(scheduledFor: unknown, now = Date.now()): number {
  return noLaterThan(now + CHECKOUT_MS, scheduledFor)
}

export async function enqueueCheckoutExpiry(orderId: number, deadline: number, now = Date.now()): Promise<void> {
  await storeJob('ExpireWalletCheckout', {
    queue: 'delivery-refunds',
    payload: { orderId },
    // The queue stores whole Unix seconds, so let the millisecond deadline arrive first.
    delay: Math.max(0, Math.ceil((deadline - now) / 1000)) + 1,
    maxTries: 8,
    backoff: [5, 15, 60, 300, 900, 1800],
  })
}

export async function recheckProcessingCheckout(orderId: number, now = Date.now()): Promise<void> {
  await enqueueCheckoutExpiry(orderId, now + PROCESSING_CHECK_SECONDS * 1000, now)
}

/** Call inside the transaction that records the refused debit. */
export async function reopenAfterRefusedDebit(orderId: number, scheduledFor: unknown, now = Date.now()): Promise<void> {
  const deadline = noLaterThan(now + REFUSED_DEBIT_MS, scheduledFor)
  const reopened = await db.updateTable('orders').set({ checkout_wallet_expires_at: deadline })
    .where('id', '=', orderId).where('status', '=', 'PENDING').where('checkout_wallet_expires_at', 'is not', null)
    .returning('id').executeTakeFirst()
  if (reopened)
    await enqueueCheckoutExpiry(orderId, deadline, now)
}
