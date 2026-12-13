import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { MAX_PIN_ATTEMPTS, rotateDropoffPin } from './phone-mask'

export type LockedHandover = { orderId: number, businessName: string, round: number }

export const lockedHandoverRows = `
  FROM orders
  JOIN businesses ON businesses.id = orders.business_id
  WHERE orders.order_type = 'DELIVERY' AND orders.status = 'OUT_FOR_DELIVERY'
    AND COALESCE(orders.merchant_delivery, businesses.self_delivery) = 1
    AND orders.dropoff_pin_failures >= ${MAX_PIN_ATTEMPTS}
    AND LENGTH(orders.dropoff_pin_code) = 4
`

// Bind a staff decision to the lock they actually saw. A late replay must
// never rotate the next handover code, even when that one has also locked.
const nextRound = '(SELECT COALESCE(MAX(round), 0) + 1 FROM handover_recoveries WHERE order_id = orders.id)'

export async function lockedHandovers(): Promise<LockedHandover[]> {
  return await db.unsafe(`
    SELECT orders.id AS orderId, businesses.name AS businessName, ${nextRound} AS round
    ${lockedHandoverRows}
    ORDER BY orders.id
  `).execute() as LockedHandover[]
}

export async function recoverHandover(orderId: number, userId: number, round: number, confirmation: 'buyer_and_restaurant_verified'): Promise<boolean> {
  return await db.transaction(async () => {
    const [eligible] = await db.unsafe(`
      SELECT orders.id ${lockedHandoverRows}
        AND orders.id = ? AND ${nextRound} = ?
    `, [orderId, round]).execute()
    if (!eligible)
      return false

    await db.insertInto('handover_recoveries')
      .values({ order_id: orderId, user_id: userId, round, confirmation })
      .execute()
    await rotateDropoffPin(orderId)
    return true
  }, sqliteWriteOptions())
}
