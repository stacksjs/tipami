import { Job } from '@stacksjs/queue'
import type { Renewal } from '../Actions/Payment/wallet-transfer'
import { runWalletTransferJob } from '../Actions/Payment/wallet-transfer'

export default new Job({
  name: 'ReconcileWalletTransfer',
  description: 'Verify and record a wallet-funded merchant transfer',
  queue: 'merchant-transfers',
  async handle(payload: { orderId: number, attempt: number, renew?: Renewal }) {
    await runWalletTransferJob(payload.orderId, payload.attempt, payload.renew)
  },
})
