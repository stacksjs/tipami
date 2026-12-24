import { Job } from '@stacksjs/queue'
import { announceKitchenOrders } from '../Actions/Merchant/kitchen-ops'

/**
 * Finds the orders that have just become a kitchen's to make and queues one
 * push for each. See `announceKitchenOrders` for what makes an order theirs.
 */
export default new Job({
  name: 'AnnounceKitchenOrders',
  description: 'Queue a new order push for each order that is paid for, or needs no payment, and is due to be made.',
  tries: 1,
  async handle() {
    return await announceKitchenOrders()
  },
})
