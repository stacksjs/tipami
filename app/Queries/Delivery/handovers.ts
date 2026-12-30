import { executeSql, sql } from '@stacksjs/database/runtime'

export const MAX_PIN_ATTEMPTS = 5

export type LockedHandover = { orderId: number, businessName: string, round: number }

export const lockedHandoverRows = sql`
  FROM orders
  JOIN businesses ON businesses.id = orders.business_id
  WHERE orders.order_type = 'DELIVERY' AND orders.status = 'OUT_FOR_DELIVERY'
    AND COALESCE(orders.merchant_delivery, businesses.self_delivery) = 1
    AND orders.dropoff_pin_failures >= ${MAX_PIN_ATTEMPTS}
    AND LENGTH(orders.dropoff_pin_code) = 4
`

// Bind a staff decision to the lock they actually saw. A late replay must
// never rotate the next handover code, even when that one has also locked.
const nextRound = sql`(SELECT COALESCE(MAX(round), 0) + 1 FROM handover_recoveries WHERE order_id = orders.id)`

export function lockedHandovers() {
  return executeSql<LockedHandover>(sql`
    SELECT orders.id AS orderId, businesses.name AS businessName, ${nextRound} AS round
    ${lockedHandoverRows}
    ORDER BY orders.id
  `)
}

export function lockedHandoverForRound(orderId: number, round: number) {
  return executeSql(sql`
    SELECT orders.id ${lockedHandoverRows}
      AND orders.id = ${orderId} AND ${nextRound} = ${round}
  `)
}

export function recordFailedDropoffPin(orderId: number) {
  return executeSql<{ dropoff_pin_failures: number }>(sql`
    UPDATE orders SET dropoff_pin_failures = dropoff_pin_failures + 1
    WHERE id = ${orderId} AND dropoff_pin_failures < ${MAX_PIN_ATTEMPTS}
    RETURNING dropoff_pin_failures
  `)
}
