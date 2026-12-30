import { executeSql, sql } from '@stacksjs/database/runtime'

export function spendAvailableStamps(cardId: number, stamps: number) {
  return executeSql<{ id: number }>(sql`
    UPDATE loyalty_cards
    SET stamps = stamps - ${stamps}, lifetime_redemptions = lifetime_redemptions + 1
    WHERE id = ${cardId} AND stamps >= ${stamps}
    RETURNING id
  `)
}

export function markRedemptionRestored(orderId: number) {
  return executeSql<{ loyalty_card_id: number, stamps_spent: number }>(sql`
    UPDATE order_loyalty_redemptions SET restored_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE order_id = ${orderId} AND restored_at IS NULL
    RETURNING loyalty_card_id, stamps_spent
  `)
}

export function returnRedeemedStamps(cardId: number, stamps: number) {
  return executeSql(sql`
    UPDATE loyalty_cards SET stamps = stamps + ${stamps}, lifetime_redemptions = lifetime_redemptions - 1
    WHERE id = ${cardId}
  `)
}
