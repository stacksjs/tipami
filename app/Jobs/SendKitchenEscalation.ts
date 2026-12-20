import { Job } from '@stacksjs/queue'
import type { KitchenEscalationPayload } from '../Actions/Merchant/kitchen-ops'
import { KITCHEN_ESCALATION_QUEUE, KITCHEN_ESCALATION_TRIES, sendKitchenEscalation } from '../Actions/Merchant/kitchen-ops'

/**
 * Page a kitchen about an order it has left unacknowledged.
 *
 * Queued by `escalateUnacknowledgedOrders` in the transaction that claims the
 * escalation, so each order is paged once and a failed send is retried.
 */
export default new Job({
  name: 'SendKitchenEscalation',
  description: 'Page the kitchen about an order it has not acknowledged, retrying a failed send.',
  queue: KITCHEN_ESCALATION_QUEUE,
  tries: KITCHEN_ESCALATION_TRIES,
  backoff: [15, 30, 60, 120],
  async handle(payload: KitchenEscalationPayload) {
    return await sendKitchenEscalation(payload)
  },
})
