import { Job } from '@stacksjs/queue'
import type { KitchenOrderPushPayload } from '../Actions/Merchant/kitchen-ops'
import { KITCHEN_ESCALATION_QUEUE, KITCHEN_ORDER_PUSH_TRIES, sendKitchenOrderPush } from '../Actions/Merchant/kitchen-ops'

/**
 * Ring a kitchen's devices for one new order.
 *
 * Queued by `announceKitchenOrders` in the transaction that claims the order,
 * so each order rings once and a failed send is retried.
 */
export default new Job({
  name: 'SendKitchenOrderPush',
  description: 'Tell the kitchen\'s devices about a new order, retrying a failed send.',
  queue: KITCHEN_ESCALATION_QUEUE,
  tries: KITCHEN_ORDER_PUSH_TRIES,
  backoff: [10, 30],
  async handle(payload: KitchenOrderPushPayload) {
    return await sendKitchenOrderPush(payload)
  },
})
