import { dropoffCourier } from '../../Queries/Delivery/stops'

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
  const [found] = await dropoffCourier(orderId)
  if (!found)
    return null

  return {
    id: Number(found.id),
    name: String(found.name ?? ''),
    row: found,
    carrying: ['planned', 'active'].includes(String(found.route_status)) && found.stop_status !== 'completed',
  }
}
