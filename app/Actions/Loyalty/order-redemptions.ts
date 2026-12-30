import { db } from '@stacksjs/database/runtime'
import { markRedemptionRestored, returnRedeemedStamps, spendAvailableStamps } from '../../Queries/Loyalty/order-redemptions'

export interface OrderLoyaltyReward {
  cardId: number
  stamps: number
  discountCents: number
}

/** Called in the same transaction that writes the discounted order. */
export async function spendOrderLoyaltyReward(orderId: number, reward: OrderLoyaltyReward): Promise<boolean> {
  const changed = await spendAvailableStamps(reward.cardId, reward.stamps)
  if (!changed.length)
    return false

  await db.insertInto('order_loyalty_redemptions').values({
    order_id: orderId,
    loyalty_card_id: reward.cardId,
    stamps_spent: reward.stamps,
    discount_cents: reward.discountCents,
  } as never).execute()
  return true
}

/** Called inside cancellation so the order and its stamp restoration agree. */
export async function restoreOrderLoyaltyReward(orderId: number): Promise<void> {
  const [redemption] = await markRedemptionRestored(orderId)
  if (!redemption)
    return

  await returnRedeemedStamps(redemption.loyalty_card_id, redemption.stamps_spent)
}

export async function orderLoyaltyDiscount(orderId: number): Promise<number> {
  const row = await db.selectFrom('order_loyalty_redemptions')
    .where('order_id', '=', orderId)
    .select('discount_cents')
    .executeTakeFirst()
  return Number(row?.discount_cents ?? 0)
}
