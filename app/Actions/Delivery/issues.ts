import { openIssueRows } from '../../Queries/Delivery/issues'
import type { CancellationPaymentState } from '../Order/cancel'

export {
  currentInterruptedStop,
  orderHasNoOpenStops,
  currentRetry,
  courierEligibleForRetry,
  retryRoundExhausted,
  marketplaceDeliveryOrder,
  waitingForBundleCarrier,
  dispatchableOrders,
  openDeliveryRows,
} from '../../Queries/Delivery/issues'

export type DeliveryIssue = {
  stopId: number
  orderId: number
  businessName: string
  marketName: string | null
  courierName: string
  type: 'pickup' | 'dropoff'
  source: 'courier' | 'assignment'
  reason: string | null
  reportedAt: string | null
  retrying: boolean
  canRetry: boolean
  canReopen: boolean
  canCancel: boolean
  paymentState: CancellationPaymentState | null
  retryId: number | null
}

export async function openDeliveryIssues(): Promise<DeliveryIssue[]> {
  const rows = await openIssueRows()
  return rows.map(row => ({
    ...row,
    retrying: Boolean(row.retrying),
    canRetry: Boolean(row.canRetry),
    canReopen: Boolean(row.canReopen),
    canCancel: Boolean(row.canCancel),
  }))
}
