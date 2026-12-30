import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { lockedHandoverForRound } from '../../Queries/Delivery/handovers'
import { rotateDropoffPin } from './phone-mask'

export { lockedHandoverRows, lockedHandovers, type LockedHandover } from '../../Queries/Delivery/handovers'

export async function recoverHandover(orderId: number, userId: number, round: number, confirmation: 'buyer_and_restaurant_verified'): Promise<boolean> {
  return await db.transaction(async () => {
    const [eligible] = await lockedHandoverForRound(orderId, round)
    if (!eligible)
      return false

    await db.insertInto('handover_recoveries')
      .values({ order_id: orderId, user_id: userId, round, confirmation })
      .execute()
    await rotateDropoffPin(orderId)
    return true
  }, sqliteWriteOptions())
}
