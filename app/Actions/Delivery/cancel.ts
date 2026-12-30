import { cancellableInterruption } from '../../Queries/Delivery/issues'
import type { Cancellation } from '../Order/cancel'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { findCancellation, recordOrderCancellation, retryCancellationPayment } from '../Order/cancel'
import { offerReadyDeliveries } from './dispatch'

export async function cancelFailedDelivery(stopId: number, userId: number): Promise<Cancellation | undefined> {
  return await db.transaction(async () => {
    const existing = await findCancellation('delivery_stop_id', stopId)
    if (existing)
      return existing

    const [failed] = await cancellableInterruption(stopId)
    if (!failed)
      return

    const cancellation = await recordOrderCancellation(failed.order_id, userId, stopId)
    await offerReadyDeliveries()
    return cancellation
  }, sqliteWriteOptions())
}

export async function retryDeliveryCancellationPayment(stopId: number): Promise<boolean> {
  const cancellation = await findCancellation('delivery_stop_id', stopId)
  return cancellation ? await retryCancellationPayment(cancellation.id) : false
}
