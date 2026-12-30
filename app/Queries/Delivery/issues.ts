import { executeSql, sql } from '@stacksjs/database/runtime'
import type { DeliveryIssue } from '../../Actions/Delivery/issues'

// A new attempt supersedes the interruption while keeping its stop history.
export const currentInterruptedStop = sql`
  (failed.status = 'failed' OR (failed.status = 'skipped' AND EXISTS (
    SELECT 1 FROM delivery_assignment_releases WHERE delivery_stop_id = failed.id
  )))
  AND failed.delivery_route_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM delivery_stops AS later
    WHERE later.order_id = failed.order_id AND (
      later.delivery_route_id > failed.delivery_route_id
      OR (later.delivery_route_id = failed.delivery_route_id AND later.status = 'failed' AND later.id > failed.id)
    )
  )
`

export const orderHasNoOpenStops = sql`
  NOT EXISTS (
    SELECT 1 FROM delivery_stops AS open
    WHERE open.order_id = orders.id AND open.status IN ('pending', 'en_route', 'arrived')
  )
`

export const currentRetry = sql`
  retry.delivery_route_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM delivery_retries AS later
    WHERE later.delivery_stop_id = retry.delivery_stop_id AND later.round > retry.round
  )
`

// Immediately after an assignment is released, offer the order to a different courier.
// Operations can reopen an exhausted round if the original courier is available again.
export const courierEligibleForRetry = sql`
  NOT EXISTS (
    SELECT 1 FROM delivery_assignment_releases AS release
    JOIN delivery_routes AS released_route ON released_route.id = release.delivery_route_id
    WHERE release.delivery_stop_id = retry.delivery_stop_id AND retry.round = 1
      AND released_route.courier_id = couriers.id
  )
`

// An untried linked courier can still come on shift. A round only runs out
// after all current candidates have had an offer and the queue has closed it.
export const retryRoundExhausted = sql`
  markets.is_active = 1
  AND NOT EXISTS (
    SELECT 1 FROM delivery_offers
    WHERE order_id = orders.id AND status = 'pending'
  )
  AND EXISTS (
    SELECT 1 FROM courier_markets
    JOIN couriers ON couriers.id = courier_markets.courier_id AND couriers.user_id IS NOT NULL
    WHERE courier_markets.market_id = markets.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM courier_markets
    JOIN couriers ON couriers.id = courier_markets.courier_id AND couriers.user_id IS NOT NULL
    WHERE courier_markets.market_id = markets.id AND ${courierEligibleForRetry}
      AND NOT EXISTS (SELECT 1 FROM delivery_offers AS offered WHERE offered.delivery_retry_id = retry.id
        AND offered.courier_id = couriers.id AND offered.status IN ('declined', 'expired', 'withdrawn'))
  )
`

// Older orders still read the business setting. New orders keep their checkout method.
export const marketplaceDeliveryOrder = sql`COALESCE(orders.merchant_delivery, businesses.self_delivery) = 0`

/**
 * A bundled add-on that has never been on a route while its parent's food is
 * still in the kitchen: it rides with the parent (`attachBundledOrders`) and
 * is not offered on its own. See `Order/bundle.ts`.
 */
export const waitingForBundleCarrier = sql`(
  orders.bundle_parent_order_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM delivery_stops WHERE order_id = orders.id)
  AND EXISTS (
    SELECT 1 FROM orders AS carrier
    WHERE carrier.id = orders.bundle_parent_order_id AND carrier.status IN ('PENDING', 'PROCESSING', 'SHIPPED')
  )
)`

export const dispatchableOrders = sql`
  SELECT orders.id AS order_id, retry.id AS retry_id, markets.id AS market_id, businesses.latitude, businesses.longitude
  FROM orders
  JOIN businesses ON businesses.id = orders.business_id
  JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id) AND markets.is_active = 1
  LEFT JOIN delivery_stops AS failed ON failed.order_id = orders.id AND ${currentInterruptedStop}
  LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
  WHERE orders.order_type = 'DELIVERY' AND orders.status = 'SHIPPED' AND ${marketplaceDeliveryOrder}
    AND (
      NOT EXISTS (SELECT 1 FROM delivery_stops WHERE order_id = orders.id)
      OR (retry.id IS NOT NULL AND ${orderHasNoOpenStops})
    )
    AND NOT ${waitingForBundleCarrier}
`

export const openDeliveryRows = sql`
    FROM delivery_stops AS failed
    JOIN orders ON orders.id = failed.order_id
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    JOIN delivery_routes AS delivery ON delivery.id = failed.delivery_route_id
    LEFT JOIN delivery_assignment_releases AS release ON release.delivery_stop_id = failed.id
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
    LEFT JOIN delivery_cancellations AS cancellation ON cancellation.delivery_stop_id = failed.id
    WHERE ${currentInterruptedStop}
      AND orders.order_type = 'DELIVERY'
      AND (orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY') OR cancellation.payment_state IN ('pending', 'review'))
`

type IssueFlag = 'retrying' | 'canRetry' | 'canReopen' | 'canCancel'
type IssueRow = Omit<DeliveryIssue, IssueFlag> & Record<IssueFlag, number>

export function openIssueRows() {
  return executeSql<IssueRow>(sql`
    SELECT failed.id AS stopId, orders.id AS orderId, businesses.name AS businessName,
      markets.name AS marketName, delivery.courier AS courierName, failed.type,
      CASE WHEN release.id IS NULL THEN 'courier' ELSE 'assignment' END AS source,
      COALESCE(release.reason, failed.notes) AS reason, delivery.completed_at AS reportedAt,
      (retry.id IS NOT NULL AND cancellation.id IS NULL) AS retrying,
      cancellation.payment_state AS paymentState,
      (cancellation.id IS NULL AND ${marketplaceDeliveryOrder} AND ${orderHasNoOpenStops}) AS canCancel,
      (retry.id IS NULL AND orders.status = 'SHIPPED' AND ${marketplaceDeliveryOrder} AND ${orderHasNoOpenStops}) AS canRetry,
      (retry.id IS NOT NULL AND orders.status = 'SHIPPED' AND ${marketplaceDeliveryOrder}
        AND ${orderHasNoOpenStops} AND ${retryRoundExhausted}) AS canReopen,
      retry.id AS retryId
    ${openDeliveryRows}
    ORDER BY delivery.completed_at DESC, failed.id DESC
  `)
}

export function cancellableInterruption(stopId: number) {
  return executeSql<{ order_id: number }>(sql`
    SELECT orders.id AS order_id
    FROM delivery_stops AS failed
    JOIN orders ON orders.id = failed.order_id
    JOIN businesses ON businesses.id = orders.business_id
    WHERE failed.id = ${stopId} AND ${currentInterruptedStop} AND ${orderHasNoOpenStops}
      AND orders.order_type = 'DELIVERY' AND orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY')
      AND ${marketplaceDeliveryOrder}
  `)
}

export function retryableInterruption(stopId: number, priorRetryId: number | null) {
  return executeSql<{ type: 'pickup' | 'dropoff', order_id: number }>(sql`
    SELECT failed.type, orders.id AS order_id
    FROM delivery_stops AS failed
    JOIN orders ON orders.id = failed.order_id
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
    WHERE failed.id = ${stopId} AND ${currentInterruptedStop} AND ${orderHasNoOpenStops}
      AND orders.order_type = 'DELIVERY' AND orders.status = 'SHIPPED' AND ${marketplaceDeliveryOrder}
      AND (${priorRetryId} IS NULL OR (retry.id = ${priorRetryId} AND ${retryRoundExhausted}))
  `)
}
