import { executeSql, sql } from '@stacksjs/database/runtime'
import { currentRetry, retryRoundExhausted } from '../Delivery/issues'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'
import { reorderAvailableSql } from './reorder'

export function trackingStops(orderId: number) {
  return executeSql<{
    id: number
    stop_latitude: number | null
    stop_longitude: number | null
    delivery_route_id: number | null
    type: 'pickup' | 'dropoff'
    status: string
    eta_at: unknown
    arrived_at: unknown
    notified_nearby_at: unknown
    route_status: string | null
    route_started_at: string | null
    position_on_route: number
    market_slug: string | null
    business_type: string | null
    vehicle_type: string | null
    courier_name: string | null
    latitude: number | null
    longitude: number | null
    heading: number | null
    last_ping_at: unknown
    retry_id: number | null
    release_id: number | null
    retry_exhausted: number | null
  }>(sql`
    SELECT stop.id, stop.latitude AS stop_latitude, stop.longitude AS stop_longitude,
      stop.delivery_route_id, stop.type, stop.status, stop.eta_at, stop.arrived_at, stop.notified_nearby_at,
      delivery.status AS route_status, delivery.started_at AS route_started_at, delivery.vehicle_type, markets.slug AS market_slug,
      businesses.type AS business_type,
      courier.name AS courier_name, courier.latitude,
      courier.longitude, courier.heading, courier.last_ping_at, retry.id AS retry_id, release.id AS release_id,
      EXISTS (
        SELECT 1 FROM courier_pings AS ping
        WHERE ping.courier_id = courier.id AND ping.recorded_at = courier.last_ping_at AND ping.delivery_route_id = delivery.id
      ) AS position_on_route,
      (retry.id IS NOT NULL AND ${retryRoundExhausted}) AS retry_exhausted
    FROM delivery_stops AS stop
    JOIN orders ON orders.id = stop.order_id
    LEFT JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    LEFT JOIN delivery_routes AS delivery ON delivery.id = stop.delivery_route_id
    LEFT JOIN delivery_assignment_releases AS release ON release.delivery_stop_id = stop.id
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = stop.id AND ${currentRetry}
    LEFT JOIN couriers AS courier ON courier.id = delivery.courier_id
      AND delivery.status IN ('planned', 'active')
      AND stop.status IN ('pending', 'en_route', 'arrived')
    WHERE stop.order_id = ${orderId}
    ORDER BY stop.delivery_route_id DESC, stop.sequence, stop.id
  `)
}

export function pendingOrderPayment(orderId: number) {
  return executeSql(sql`SELECT 1 FROM orders WHERE orders.id = ${orderId} AND orders.status = 'PENDING' AND (${unconfirmedOrderPayment})`)
}

export function orderBusinessDetails(orderId: number) {
  return executeSql(sql`
    SELECT businesses.name, businesses.slug, businesses.type, businesses.address, businesses.city,
      businesses.latitude, businesses.longitude, businesses.is_partner, businesses.self_delivery, markets.timezone
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    WHERE orders.id = ${orderId}
  `)
}

export function buyerOrderBusinesses(orderIds: readonly number[], now: string) {
  return executeSql(sql`
    SELECT o.id AS order_id, b.name, b.slug, b.type, b.cuisine, b.is_partner, original.timezone,
      CASE WHEN ${reorderAvailableSql(now)} THEN 1 ELSE 0 END AS can_reorder
    FROM orders o
    JOIN businesses b ON b.id = o.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    LEFT JOIN markets original ON original.id = COALESCE(o.market_id, b.market_id)
    WHERE o.id IN (${sql.list(orderIds)})
  `)
}
