import { executeSql, sql } from '@stacksjs/database/runtime'
import type { DispatchProgress } from '../../Actions/Delivery/dispatch'
import { currentInterruptedStop, currentRetry, dispatchableOrders, retryRoundExhausted, marketplaceDeliveryOrder, waitingForBundleCarrier } from './issues'

export function activeMarketCouriers(marketId: number | null, courierId: number | null) {
  return executeSql(sql`
    SELECT couriers.*
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    JOIN markets ON markets.id = courier_markets.market_id AND markets.is_active = 1
    WHERE courier_markets.market_id = ${marketId} AND couriers.status = 'active' AND (${courierId} IS NULL OR couriers.id = ${courierId})
    ORDER BY couriers.id
  `)
}

export function bundledOrdersForPickup(parentOrderId: number | null) {
  return executeSql<{
    order_id: number
    business_id: number
    route_id: number
    courier_id: number
    parent_pickup_id: number
    parent_dropoff_id: number
  }>(sql`
    SELECT child.id AS order_id, child.business_id, pickup.delivery_route_id AS route_id, route.courier_id,
      pickup.id AS parent_pickup_id, dropoff.id AS parent_dropoff_id
    FROM orders AS child
    JOIN orders AS parent ON parent.id = child.bundle_parent_order_id AND parent.status IN ('PENDING', 'PROCESSING', 'SHIPPED')
    JOIN delivery_stops AS pickup ON pickup.order_id = parent.id AND pickup.type = 'pickup'
      AND pickup.status IN ('pending', 'en_route', 'arrived')
    JOIN delivery_stops AS dropoff ON dropoff.order_id = parent.id AND dropoff.type = 'dropoff'
      AND dropoff.delivery_route_id = pickup.delivery_route_id AND dropoff.status = 'pending'
    JOIN delivery_routes AS route ON route.id = pickup.delivery_route_id AND route.courier_id IS NOT NULL
    WHERE child.order_type = 'DELIVERY' AND child.status = 'SHIPPED'
      AND NOT EXISTS (SELECT 1 FROM delivery_stops WHERE delivery_stops.order_id = child.id)
      AND (${parentOrderId} IS NULL OR parent.id = ${parentOrderId})
    ORDER BY child.id
  `)
}

export function incrementBundledStops(routeId: number) {
  return executeSql(sql`UPDATE delivery_routes SET stops = stops + 2 WHERE id = ${routeId}`)
}

export function shiftStopsFrom(routeId: number, sequence: number) {
  return executeSql(sql`
    UPDATE delivery_stops SET sequence = sequence + 1 WHERE delivery_route_id = ${routeId} AND sequence >= ${sequence}
  `)
}

export function ordersAwaitingOffers(firstOrderId: number | null) {
  return executeSql<{
    order_id: number
    retry_id: number | null
    market_id: number
    latitude: number | null
    longitude: number | null
  }>(sql`
    WITH dispatchable AS (${dispatchableOrders})
    SELECT * FROM dispatchable
    WHERE NOT EXISTS (
      SELECT 1 FROM delivery_offers
      WHERE delivery_offers.order_id = dispatchable.order_id AND delivery_offers.status = 'pending'
    )
    ORDER BY CASE WHEN order_id = ${firstOrderId} THEN 0 ELSE 1 END, order_id
  `)
}

export function availableMarketCouriers(marketIds: readonly number[]) {
  return executeSql<{ market_id: number, id: number, latitude: number | null, longitude: number | null }>(sql`
    SELECT courier_markets.market_id, couriers.id, couriers.latitude, couriers.longitude
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    WHERE courier_markets.market_id IN (${sql.list(marketIds)})
      AND couriers.status = 'active'
      AND couriers.user_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM delivery_offers
        WHERE delivery_offers.courier_id = couriers.id AND delivery_offers.status = 'pending'
      )
    ORDER BY couriers.id
  `)
}

export function releasedCouriersByRetry(retryIds: readonly number[]) {
  return executeSql<{ retry_id: number, courier_id: number }>(sql`
    SELECT retry.id AS retry_id, released_route.courier_id
    FROM delivery_retries AS retry
    JOIN delivery_assignment_releases AS release ON release.delivery_stop_id = retry.delivery_stop_id
    JOIN delivery_routes AS released_route ON released_route.id = release.delivery_route_id
    WHERE retry.round = 1 AND retry.id IN (${sql.list(retryIds)})
  `)
}

export function deliveryMarketForOrder(orderId: number) {
  return executeSql<{ market_id: number }>(sql`
    SELECT COALESCE(orders.market_id, businesses.market_id) AS market_id
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    WHERE orders.id = ${orderId}
  `)
}

export function eligibleOfferCourier(courierId: number, marketId: number | null) {
  return executeSql(sql`
    SELECT couriers.*
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    JOIN markets ON markets.id = courier_markets.market_id AND markets.is_active = 1
    WHERE couriers.id = ${courierId} AND courier_markets.market_id = ${marketId}
      AND couriers.status IN ('active', 'on_delivery') AND couriers.user_id IS NOT NULL
  `)
}

export function processablePreorder(orderId: number, retryId: number | null) {
  return executeSql(sql`
    SELECT id FROM orders WHERE id = ${orderId} AND ${retryId} IS NULL
      AND NOT EXISTS (SELECT 1 FROM delivery_stops WHERE order_id = orders.id)
      AND NOT ${waitingForBundleCarrier}
  `)
}

export function dispatchableRetry(orderId: number, retryId: number | null) {
  return executeSql(sql`
    WITH dispatchable AS (${dispatchableOrders})
    SELECT order_id FROM dispatchable WHERE order_id = ${orderId} AND retry_id IS ${retryId}
  `)
}

export function businessDispatchProgress(now: number, businessId: number) {
  return executeSql<{ id: number, progress: DispatchProgress }>(sql`
    SELECT orders.id,
      CASE
        WHEN failed.id IS NOT NULL AND retry.id IS NULL THEN 'failed'
        WHEN EXISTS (
          SELECT 1 FROM delivery_stops AS open
          WHERE open.order_id = orders.id AND open.status IN ('pending', 'en_route', 'arrived')
        ) THEN 'assigned'
        WHEN EXISTS (
          SELECT 1 FROM delivery_offers
          JOIN courier_markets ON courier_markets.courier_id = delivery_offers.courier_id
            AND courier_markets.market_id = markets.id
          JOIN couriers ON couriers.id = courier_markets.courier_id
          WHERE delivery_offers.order_id = orders.id AND delivery_offers.status = 'pending'
            AND delivery_offers.delivery_retry_id IS retry.id
            AND delivery_offers.expires_at > ${now} AND couriers.status = 'active'
            AND couriers.user_id IS NOT NULL AND markets.is_active = 1
        ) THEN 'offered'
        WHEN retry.id IS NOT NULL AND ${retryRoundExhausted} THEN 'exhausted'
        WHEN EXISTS (
          SELECT 1 FROM courier_markets
          JOIN couriers ON couriers.id = courier_markets.courier_id
          WHERE courier_markets.market_id = markets.id AND markets.is_active = 1
            AND couriers.user_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM delivery_offers
              WHERE delivery_offers.order_id = orders.id AND delivery_offers.courier_id = couriers.id
                AND delivery_offers.delivery_retry_id IS retry.id
            )
        ) THEN 'waiting'
        ELSE 'uncovered'
      END AS progress
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    LEFT JOIN delivery_stops AS failed ON failed.order_id = orders.id AND ${currentInterruptedStop}
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
    WHERE businesses.id = ${businessId} AND ${marketplaceDeliveryOrder}
      AND orders.order_type = 'DELIVERY' AND orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY')
  `)
}
