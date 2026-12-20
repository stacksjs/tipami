import { db } from '@stacksjs/database'

export interface OrderCourier {
  id: number
  name: string
  /** The courier row, with the drop-off's `stop_status` and its route's `route_status`. */
  row: Record<string, unknown>
  /** On a live route and not yet handed over. */
  carrying: boolean
}

/**
 * The courier bringing an order, or the one who brought it.
 *
 * One answer for the buyer's hand-off card and for the rating that thanks or
 * blames somebody, so the two can never name different people. A drop-off that
 * was completed wins: that courier handed the food over. Otherwise the newest
 * route whose drop-off is still live. A drop-off that was skipped (the courier
 * released it) or failed is not carrying the order, so its courier is nobody's
 * answer, not even as a fallback.
 */
export async function orderCourier(orderId: number): Promise<OrderCourier | null> {
  const [found] = await db.unsafe(`
    SELECT courier.*, stop.status AS stop_status, route.status AS route_status
    FROM delivery_stops AS stop
    JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
    JOIN couriers AS courier ON courier.id = route.courier_id
    WHERE stop.order_id = ? AND stop.type = 'dropoff' AND stop.status IN ('pending', 'en_route', 'arrived', 'completed')
    ORDER BY (stop.status = 'completed') DESC, route.id DESC, stop.id DESC
    LIMIT 1
  `, [orderId]).execute() as Array<Record<string, unknown>>
  if (!found)
    return null

  return {
    id: Number(found.id),
    name: String(found.name ?? ''),
    row: found,
    carrying: ['planned', 'active'].includes(String(found.route_status)) && found.stop_status !== 'completed',
  }
}
