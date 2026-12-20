import { defineListener } from '@stacksjs/events'
import { log } from '@stacksjs/logging'
import { recordLoyaltyStamp } from '../Actions/Loyalty/stamps'
import { qualifyMerchantReferral } from '../Actions/Merchant/referrals'

export interface OrderDeliveredPayload {
  orderId: number
  businessId: number
  subtotalCents: number
}

declare module '@stacksjs/events' {
  interface AppEvents {
    /** An order reached DELIVERED, and the write that moved it there has committed. */
    'order:delivered': OrderDeliveredPayload
  }
}

/**
 * The rewards a delivered order earns: the buyer's punch-card stamp and, for
 * a restaurant's first order, the restaurant-to-restaurant referral bonus.
 *
 * Runs on `order:delivered`, which `advanceOrder` and the courier's dropoff
 * dispatch after their transaction commits, so a rolled-back delivery never
 * stamps a card. Both steps are idempotent per order, and each failure is
 * logged without stopping the other.
 */
export async function handleOrderDelivered(payload: OrderDeliveredPayload): Promise<void> {
  try {
    await recordLoyaltyStamp(payload.orderId)
  }
  catch (error) {
    log.error('The loyalty stamp for a delivered order could not be recorded', { orderId: payload.orderId, error })
  }
  try {
    await qualifyMerchantReferral(payload.businessId, payload.orderId, payload.subtotalCents)
  }
  catch (error) {
    log.error('The restaurant referral for a delivered order could not be qualified', { orderId: payload.orderId, error })
  }
}

export default defineListener({
  listensTo: 'order:delivered',
  handle: handleOrderDelivered,
})
