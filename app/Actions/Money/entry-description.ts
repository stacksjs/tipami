const descriptions = {
  food_and_drink: { kind: 'order_revenue', text: 'Food and drink' },
  farm_box: { kind: 'order_revenue', text: 'Farm share box' },
  kitchen_tip: { kind: 'order_revenue', text: 'Tip for the kitchen' },
  service_fee: { kind: 'service_fee', text: 'Service fee' },
  delivery: { kind: 'delivery_fee', text: 'Delivery' },
  tip: { kind: 'tip', text: 'Tip' },
  dine_staff_tip: { kind: 'tip', text: 'Dine-in staff tip' },
  party_tax: { kind: 'tax_collected', text: 'Sales tax held for remittance' },
  tax_inside: { kind: 'tax_withheld', text: 'Tax inside the menu price' },
  platform_tax_inside: { kind: 'tax_withheld', text: 'Tax included in the service fee' },
  delivery_tax_inside: { kind: 'tax_withheld', text: 'Tax included in the delivery fee' },
  order_cancellation: { kind: 'refund', text: 'Order cancellation' },
  checkout_wallet_funding: { kind: 'adjustment', text: 'Wallet credit applied' },
  bundled_delivery: { kind: 'adjustment', text: 'Bundled delivery covered by Tipami' },
  payment_dispute: { kind: 'adjustment', text: 'Payment held by a card dispute' },
  payment_dispute_returned: { kind: 'adjustment', text: 'Disputed payment returned' },
  outside_refund: { kind: 'adjustment', text: 'Refund made in Stripe' },
  outside_refund_returned: { kind: 'adjustment', text: 'Refund made in Stripe returned' },
  reversal_in_cancellation: { kind: 'adjustment', text: 'Already part of the order cancellation' },
  dine_refund_paid_directly: { kind: 'adjustment', text: 'Refund the restaurant paid to the guest' },
  dine_paid_directly: { kind: 'adjustment', text: 'Table share paid at the restaurant' },
  dine_written_off: { kind: 'adjustment', text: 'Unpaid table share written off' },
  support_credit: { kind: 'refund', text: 'Order support credit' },
  support_credit_funding: { kind: 'refund', text: 'Order support credit set aside for the buyer' },
  stamp_card_reward: { kind: 'adjustment', text: 'Stamp card reward' },
  stamp_card_funding: { kind: 'adjustment', text: 'Stamp card reward set aside for the buyer' },
  dine_share_refund: { kind: 'refund', text: 'Dine-in share refund' },
  dine_refund_failed: { kind: 'refund', text: 'Dine-in refund failed' },
  stripe_merchant_transfer: { kind: 'payout', text: 'Stripe transfer to merchant balance' },
  stripe_courier_transfer: { kind: 'payout', text: 'Stripe transfer to courier balance' },
  stripe_transfer_reversal: { kind: 'payout', text: 'Stripe transfer reversal' },
  demo_payout: { kind: 'payout', text: 'Payout' },
} as const

export type LedgerDescriptionKey = keyof typeof descriptions

export const ledgerDescriptionKeys = Object.keys(descriptions) as LedgerDescriptionKey[]

const legacyDescriptions = new Map<string, LedgerDescriptionKey>(ledgerDescriptionKeys.map(key => {
  const { kind, text } = descriptions[key]
  return [`${kind}:${text}`, key] as const
}))

export function ledgerDescription(key: LedgerDescriptionKey) {
  return { description: descriptions[key].text, description_key: key }
}

export function statementDescriptionKey(entry: {
  kind: string, description: string | null, description_key: string | null, order_id: number | null
}): LedgerDescriptionKey | null {
  if (entry.description_key !== null) {
    const key = entry.description_key as LedgerDescriptionKey
    return Object.hasOwn(descriptions, key) && descriptions[key].kind === entry.kind ? key : null
  }

  // Historical system entries used fixed text and were attached to an order,
  // apart from demo payouts. Leave other descriptions as entered.
  const key = legacyDescriptions.get(`${entry.kind}:${entry.description}`)
  return key && (key === 'demo_payout' ? entry.order_id === null : entry.order_id !== null) ? key : null
}
