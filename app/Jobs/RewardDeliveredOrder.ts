import { db } from '@stacksjs/database/runtime'
import { Job } from '@stacksjs/queue'
import { recordLoyaltyStamp } from '../Actions/Loyalty/stamps'
import { qualifyMerchantReferral } from '../Actions/Merchant/referrals'

/**
 * The rewards a delivery earns, for when `order:delivered` never ran them: the
 * server restarted between the delivery and the listener, or a write failed.
 *
 * Queued in the transaction that delivers the order, so it exists exactly when
 * the delivery does. Both rewards are given once per order, whoever asks first.
 */
export default new Job({
  name: 'RewardDeliveredOrder',
  description: 'Give the stamp and the restaurant referral a delivered order earned, if that has not happened yet',
  queue: 'delivery-refunds',
  async handle(payload: { orderId: number }) {
    const order = await db.selectFrom('orders').where('id', '=', payload.orderId)
      .select(['business_id', 'subtotal_cents', 'status']).executeTakeFirst()
    if (order?.status !== 'DELIVERED' || order.business_id == null)
      return
    await recordLoyaltyStamp(payload.orderId)
    await qualifyMerchantReferral(Number(order.business_id), payload.orderId, Number(order.subtotal_cents ?? 0))
  },
})
