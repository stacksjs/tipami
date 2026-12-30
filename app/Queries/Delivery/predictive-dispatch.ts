import { executeSql, sql } from '@stacksjs/database/runtime'
import { waitingForBundleCarrier } from './issues'

export function waitingDeliveryCount(marketId: number) {
  return executeSql<{ cnt: number }>(sql`
    SELECT COUNT(*) AS cnt
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    WHERE COALESCE(orders.market_id, businesses.market_id) = ${marketId}
      AND orders.order_type = 'DELIVERY'
      AND orders.status IN ('PROCESSING', 'SHIPPED')
      AND COALESCE(orders.merchant_delivery, businesses.self_delivery) = 0
      AND NOT EXISTS (SELECT 1 FROM delivery_stops WHERE delivery_stops.order_id = orders.id)
  `)
}

export function availableCourierCount(marketId: number) {
  return executeSql<{ cnt: number }>(sql`
    SELECT COUNT(*) AS cnt
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    WHERE courier_markets.market_id = ${marketId}
      AND couriers.status = 'active'
      AND couriers.user_id IS NOT NULL
  `)
}

export function orderForDeliveryEstimate(orderId: number) {
  return executeSql(sql`
    SELECT orders.id, orders.order_type, orders.status, orders.scheduled_for,
      COALESCE(orders.merchant_delivery, businesses.self_delivery) AS merchant_delivery,
      COALESCE(orders.market_id, businesses.market_id) AS market_id, businesses.prep_time_minutes, businesses.busy_prep_bump_minutes,
      businesses.latitude, businesses.longitude, ${waitingForBundleCarrier} AS rides_with_bundle
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    WHERE orders.id = ${orderId}
  `)
}

export function couriersForTravelEstimate(marketId: number) {
  return executeSql<{ latitude: number | null, longitude: number | null, vehicle_type: string | null }>(sql`
    SELECT couriers.latitude, couriers.longitude, couriers.vehicle_type
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    WHERE courier_markets.market_id = ${marketId} AND couriers.status = 'active' AND couriers.user_id IS NOT NULL
  `)
}

export function busyMarketCouriers(marketId: number, courierId: number | null, offerId: number | null, orderId: number) {
  return executeSql<{ id: number, latitude: number | null, longitude: number | null }>(sql`
    SELECT couriers.id, couriers.latitude, couriers.longitude
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    WHERE courier_markets.market_id = ${marketId}
      AND (${courierId} IS NULL OR couriers.id = ${courierId})
      AND couriers.status = 'on_delivery'
      AND couriers.user_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM delivery_offers
        WHERE delivery_offers.courier_id = couriers.id
          AND delivery_offers.id IS NOT ${offerId}
          AND (delivery_offers.status = 'pending' OR delivery_offers.order_id = ${orderId})
      )
    ORDER BY couriers.id
  `)
}

export function activeStopsForRoutes(routeIds: readonly number[]) {
  return executeSql<{
    delivery_route_id: number
    order_id: number
    type: string
    latitude: number | null
    longitude: number | null
    delivery_speed: string | null
    market_id: number | null
  }>(sql`
    SELECT stop.delivery_route_id, stop.order_id, stop.type, stop.latitude, stop.longitude, orders.delivery_speed,
      COALESCE(orders.market_id, businesses.market_id) AS market_id
    FROM delivery_stops AS stop
    JOIN orders ON orders.id = stop.order_id
    LEFT JOIN businesses ON businesses.id = orders.business_id
    WHERE stop.delivery_route_id IN (${sql.list(routeIds)})
      AND stop.status IN ('pending', 'en_route', 'arrived')
    ORDER BY stop.delivery_route_id ASC, stop.sequence ASC
  `)
}

export function orderForEarlyDispatch(orderId: number) {
  return executeSql(sql`
    SELECT orders.id, orders.status, orders.order_type, orders.delivery_speed,
      orders.delivery_fee, orders.tip_amount, orders.currency, orders.delivery_address,
      orders.delivery_latitude, orders.delivery_longitude,
      orders.dropoff_pin_latitude, orders.dropoff_pin_longitude,
      COALESCE(orders.merchant_delivery, businesses.self_delivery) AS merchant_delivery,
      markets.id AS market_id, businesses.name AS business_name, businesses.address AS pickup_address,
      businesses.latitude AS pickup_lat, businesses.longitude AS pickup_lng,
      ${waitingForBundleCarrier} AS rides_with_bundle
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id) AND markets.is_active = 1
    WHERE orders.id = ${orderId}
  `)
}

export function couriersForEarlyDispatch(marketId: number, orderId: number) {
  return executeSql<{ id: number, latitude: number | null, longitude: number | null }>(sql`
    SELECT couriers.id, couriers.latitude, couriers.longitude
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    WHERE courier_markets.market_id = ${marketId}
      AND couriers.status = 'active'
      AND couriers.user_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM delivery_offers
        WHERE delivery_offers.courier_id = couriers.id
          AND (delivery_offers.status = 'pending' OR delivery_offers.order_id = ${orderId})
      )
    ORDER BY couriers.id
  `)
}

export function pendingCourierOffer(courierId: number, now: number) {
  return executeSql(sql`
    SELECT delivery_offers.id, delivery_offers.order_id, delivery_offers.expires_at,
      delivery_offers.peak_incentive_cents, delivery_offers.is_batched,
      businesses.name AS business_name, businesses.address AS pickup_address,
      businesses.latitude AS pickup_lat, businesses.longitude AS pickup_lng,
      orders.delivery_address, orders.delivery_latitude, orders.delivery_longitude,
      orders.delivery_fee, orders.tip_amount, orders.currency, orders.delivery_speed,
      couriers.latitude AS courier_lat, couriers.longitude AS courier_lng, couriers.vehicle_type
    FROM delivery_offers
    JOIN orders ON orders.id = delivery_offers.order_id
    JOIN businesses ON businesses.id = orders.business_id
    JOIN couriers ON couriers.id = delivery_offers.courier_id
    JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id) AND markets.is_active = 1
    JOIN courier_markets ON courier_markets.courier_id = couriers.id AND courier_markets.market_id = markets.id
    WHERE delivery_offers.courier_id = ${courierId}
      AND delivery_offers.status = 'pending'
      AND delivery_offers.expires_at > ${now}
      AND couriers.status IN ('active', 'on_delivery')
      AND couriers.user_id IS NOT NULL
      AND orders.status IN ('PROCESSING', 'SHIPPED')
      AND COALESCE(orders.merchant_delivery, businesses.self_delivery) = 0
    ORDER BY delivery_offers.id DESC
    LIMIT 1
  `)
}

export function lastSequenceForRoute(routeId: number) {
  return executeSql<{ max_seq: number }>(sql`
    SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM delivery_stops WHERE delivery_route_id = ${routeId}
  `)
}
