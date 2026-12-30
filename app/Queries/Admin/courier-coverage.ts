import { executeSql, sql } from '@stacksjs/database/runtime'
import { dispatchableOrders } from '../Delivery/issues'

export function marketsWithWaitingOrders() {
  return executeSql<{ id: number, slug: string, name: string, active: number, waiting: number }>(sql`
    WITH dispatchable AS (${dispatchableOrders})
    SELECT markets.id, markets.slug, markets.name, markets.is_active AS active,
      (SELECT COUNT(*) FROM dispatchable WHERE dispatchable.market_id = markets.id
        AND NOT EXISTS (SELECT 1 FROM delivery_offers WHERE order_id = dispatchable.order_id AND status = 'pending')) AS waiting
    FROM markets ORDER BY markets.is_active DESC, markets.name
  `)
}

export function courierRoster() {
  return executeSql<{
    id: number
    name: string
    capacity: 'available' | 'offered' | 'on_delivery' | 'on_break' | 'offline'
    assignedAt: string | null
  }>(sql`
    SELECT couriers.id, couriers.name,
      CASE WHEN couriers.status = 'active' AND EXISTS (
          SELECT 1 FROM delivery_offers
          WHERE delivery_offers.courier_id = couriers.id AND delivery_offers.status = 'pending'
        ) THEN 'offered'
        WHEN couriers.status = 'active' THEN 'available'
        ELSE couriers.status END AS capacity,
      (SELECT MIN(strftime('%Y-%m-%dT%H:%M:%fZ', delivery_routes.created_at)) FROM delivery_routes
        WHERE delivery_routes.courier_id = couriers.id AND delivery_routes.status = 'planned'
          AND delivery_routes.started_at IS NULL) AS assignedAt
    FROM couriers WHERE couriers.user_id IS NOT NULL ORDER BY couriers.name
  `)
}
