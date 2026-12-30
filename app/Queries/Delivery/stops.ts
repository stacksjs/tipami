import { executeSql, sql } from '@stacksjs/database/runtime'

export function previousCourierStop(stopId: number, courierId: number, status: 'completed' | 'failed') {
  return executeSql(sql`
    SELECT stop.* FROM delivery_stops AS stop
    JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
    WHERE stop.id = ${stopId} AND route.courier_id = ${courierId} AND stop.status = ${status}
  `)
}

export function dropoffCourier(orderId: number) {
  return executeSql(sql`
    SELECT courier.*, stop.status AS stop_status, route.status AS route_status
    FROM delivery_stops AS stop
    JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
    JOIN couriers AS courier ON courier.id = route.courier_id
    WHERE stop.order_id = ${orderId} AND stop.type = 'dropoff' AND stop.status IN ('pending', 'en_route', 'arrived', 'completed')
    ORDER BY (stop.status = 'completed') DESC, route.id DESC, stop.id DESC
    LIMIT 1
  `)
}
