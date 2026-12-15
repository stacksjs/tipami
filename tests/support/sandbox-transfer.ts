import type { WalletTransferProvider } from '../../app/Actions/Payment/wallet-transfer-provider'
import { reconcileWalletTransfer } from '../../app/Actions/Payment/wallet-transfer'
import { stripeWalletTransfers } from '../../app/Actions/Payment/wallet-transfer-provider'

type FundingReason = 'no_funding_candidate' | 'available_below_required' | 'stripe_balance_insufficient'

/** Observe the normal reconciler in sandbox tests. Only a fixed reason leaves this boundary. */
export async function reconcileSandboxTransfer(
  orderId: number,
  load: () => Promise<WalletTransferProvider | null> = stripeWalletTransfers,
) {
  let reason: FundingReason | undefined
  const state = await reconcileWalletTransfer(orderId, async () => {
    const provider = await load()
    if (!provider)
      return null
    return {
      ...provider,
      async funding(...args) {
        const selected = await provider.funding(...args)
        if (!selected)
          reason = 'no_funding_candidate'
        return selected
      },
      async available(currency) {
        const balance = await provider.available(currency)
        // Only reported if the reconciler stops here with awaiting_balance.
        reason = 'available_below_required'
        return balance
      },
      async create(...args) {
        reason = undefined
        try {
          return await provider.create(...args)
        }
        catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'balance_insufficient')
            reason = 'stripe_balance_insufficient'
          throw error
        }
      },
    }
  })
  return { state, reason: state === 'awaiting_balance' ? reason : undefined }
}
