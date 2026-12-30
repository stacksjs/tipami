import { executeSql, sql } from '@stacksjs/database/runtime'
import { marketplaceDeliveryOrder } from './issues'

const recoverable = sql`
  SELECT route.id AS routeId, orders.id AS orderId, courier.id AS courierId, courier.name AS courierName,
    pickup.id AS pickupId, businesses.name AS businessName, markets.id AS marketId,
    strftime('%Y-%m-%dT%H:%M:%fZ', route.created_at) AS assignedAt
  FROM delivery_routes AS route
  JOIN delivery_stops AS pickup ON pickup.delivery_route_id = route.id AND pickup.type = 'pickup' AND pickup.status = 'pending'
  JOIN delivery_stops AS dropoff ON dropoff.delivery_route_id = route.id AND dropoff.order_id = pickup.order_id
    AND dropoff.type = 'dropoff' AND dropoff.status = 'pending'
  JOIN orders ON orders.id = pickup.order_id
  JOIN businesses ON businesses.id = orders.business_id
  JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
  JOIN couriers AS courier ON courier.id = route.courier_id
  WHERE route.status = 'planned' AND route.started_at IS NULL AND route.completed_at IS NULL
    AND orders.status = 'SHIPPED' AND orders.order_type = 'DELIVERY' AND ${marketplaceDeliveryOrder}
    AND NOT EXISTS (SELECT 1 FROM delivery_stops AS other WHERE other.delivery_route_id = route.id AND other.id NOT IN (pickup.id, dropoff.id))
    AND NOT EXISTS (SELECT 1 FROM delivery_stops AS later WHERE later.order_id = orders.id AND later.delivery_route_id > route.id)
    AND NOT EXISTS (SELECT 1 FROM delivery_stops AS other WHERE other.order_id = orders.id
      AND other.delivery_route_id IS NOT route.id AND other.status IN ('pending', 'en_route', 'arrived'))
`

export type Assignment = {
  routeId: number
  orderId: number
  courierId: number
  courierName: string
  pickupId: number
  businessName: string
  marketId: number
  assignedAt: string
}

export function recoverableAssignments() {
  return executeSql<Assignment>(sql`${recoverable} ORDER BY route.created_at, route.id`)
}

export function previousAssignmentRelease(routeId: number) {
  return executeSql<{ reason: string, orderId: number }>(sql`
    SELECT release.reason, stop.order_id AS orderId
    FROM delivery_assignment_releases AS release
    JOIN delivery_stops AS stop ON stop.id = release.delivery_stop_id
    WHERE release.delivery_route_id = ${routeId}
  `)
}

export function recoverableAssignment(routeId: number) {
  return executeSql<Assignment>(sql`${recoverable} AND route.id = ${routeId}`)
}

export function acceptedRouteOffer(orderId: number, courierId: number, routeId: number) {
  return executeSql<{ id: number }>(sql`
    SELECT offer.id FROM delivery_offers AS offer
    LEFT JOIN delivery_retries AS retry ON retry.id = offer.delivery_retry_id
    WHERE offer.order_id = ${orderId} AND offer.courier_id = ${courierId} AND offer.status = 'accepted'
      AND (retry.delivery_route_id = ${routeId} OR (offer.delivery_retry_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM delivery_retries WHERE delivery_route_id = ${routeId}
      )))
    ORDER BY offer.id DESC LIMIT 1
  `)
}
