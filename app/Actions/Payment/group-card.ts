import { sandboxKeys } from './sandbox'
import { isExpectedStripeMode } from './stripe-mode'
import { reportProviderFailure } from './provider-error'

export interface VerifiedGroupPaymentIntent {
  id: string
  status: string
  livemode: boolean
  amount: number
  amountReceived: number
  currency: string
  metadata?: Record<string, string>
}

export function fullyCaptured(intent: { amount: number, latest_charge: string | null | {
  livemode: boolean, disputed: boolean, amount_refunded: number, amount_captured: number
} }): boolean {
  const charge = intent.latest_charge
  return !!charge && typeof charge !== 'string' && isExpectedStripeMode(charge) && !charge.disputed
    && charge.amount_refunded === 0 && charge.amount_captured === intent.amount
}

export async function retrieveStripePaymentIntent(id: string): Promise<VerifiedGroupPaymentIntent | null> {
  if ('reason' in sandboxKeys())
    return null
  try {
    const { stripe } = await import('@stacksjs/payments')
    const intent = await stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] })
    if (!fullyCaptured(intent) || intent.transfer_data || intent.application_fee_amount)
      return null
    return {
      id: intent.id,
      status: intent.status,
      livemode: intent.livemode,
      amount: intent.amount,
      amountReceived: intent.amount_received,
      currency: intent.currency,
      metadata: intent.metadata ?? {},
    }
  }
  catch (error) {
    reportProviderFailure('Could not verify a group share card payment', error, { intentId: id })
    return null
  }
}
