import { db } from '@stacksjs/database/runtime'
import { fullyRefunded, reconcileLoyaltyStampRefund } from './stamps'

/**
 * Keep what an order earned its buyer in step with its refunds: the stamp on
 * their card, and the referral credit both friends got for it.
 *
 * Writes without opening a transaction of its own: call it inside the write
 * transaction that changed the refund, so they commit together.
 */
export async function reconcileRefundedRewards(orderId: number): Promise<void> {
  await reconcileLoyaltyStampRefund(orderId)
  await reconcileReferralRefund(orderId)
}

/** The same for every round on a dine-in tab, after one of its shares was refunded. */
export async function reconcileTabRewards(tabId: number): Promise<void> {
  const rounds = await db.selectFrom('orders').where('tab_id', '=', tabId).select('id').execute()
  for (const round of rounds)
    await reconcileRefundedRewards(Number(round.id))
}

/** A referral pays for a friend's first paid order. Refunded in full, it was not one. Undone if that refund then fails. */
async function reconcileReferralRefund(orderId: number): Promise<void> {
  const referral = await db.selectFrom('order_referrals').where('order_id', '=', orderId)
    .where('status', 'in', ['rewarded', 'reversed'])
    .select(['id', 'code', 'status', 'referrer_customer_id', 'referee_customer_id', 'reward_cents', 'currency']).executeTakeFirst()
  if (!referral)
    return
  const refunded = await fullyRefunded(orderId)
  if (refunded === (referral.status === 'reversed'))
    return

  await db.updateTable('order_referrals').set({ status: refunded ? 'reversed' : 'rewarded', updated_at: new Date().toISOString() })
    .where('id', '=', referral.id).execute()
  await db.insertInto('store_credits').values([referral.referrer_customer_id, referral.referee_customer_id!].map(customerId => ({
    uuid: crypto.randomUUID(),
    customer_id: customerId,
    business_id: null,
    amount_cents: refunded ? -referral.reward_cents : referral.reward_cents,
    currency: referral.currency,
    reason: refunded ? `Referral reward returned, order refunded (${referral.code})` : `Referral reward restored (${referral.code})`,
    order_id: orderId,
  }))).execute()
}
