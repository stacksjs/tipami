import { executeSql, sql } from '@stacksjs/database/runtime'

export function activeCourierDropoff(orderId: number) {
  return executeSql<{ courier_id: number, stop_status: string }>(sql`
    SELECT route.courier_id AS courier_id, stop.status AS stop_status
    FROM delivery_stops AS stop
    JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
    WHERE stop.order_id = ${orderId} AND stop.type = 'dropoff'
      AND route.status IN ('planned', 'active') AND stop.status IN ('pending', 'en_route', 'arrived')
      AND route.courier_id IS NOT NULL
    ORDER BY route.id DESC
    LIMIT 1
  `)
}

export function insertOrderMessage(orderId: number, side: 'buyer' | 'courier', text: string, key: string | null) {
  return executeSql(sql`
    INSERT INTO order_messages (uuid, order_id, sender, body, send_key) VALUES (${crypto.randomUUID()}, ${orderId}, ${side}, ${text}, ${key})
    ON CONFLICT (order_id, sender, send_key) DO NOTHING
  `)
}
