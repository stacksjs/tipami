/**
 * What an order costs, and who each part of it belongs to.
 *
 * Delegated to `@stacksjs/commerce/marketplace-pricing` and `@stacksjs/commerce/splits`
 * so Tipami and every Stacks marketplace share one audited pricing engine.
 */

import type { MarketplacePricingInput } from '@stacksjs/commerce/marketplace-pricing'
import { DEFAULT_PRIORITY_FEE_CENTS, calculatePromoDiscount, marketplaceLineTotalCents, priceMarketplaceOrder } from '@stacksjs/commerce/marketplace-pricing'
import { computePassFeeSavings } from '../../Shared/order-offers'

export type {
  MarketplaceDiscount as Discount,
  PricedLine,
  MarketplacePricing as Pricing,
} from '@stacksjs/commerce/marketplace-pricing'

export {
  calculateDistanceDeliveryFee as deliveryFee,
  marketplaceLineTotalCents as lineTotalCents,
  calculatePromoDiscount as promoDiscount,
} from '@stacksjs/commerce/marketplace-pricing'

export { splitEvenly } from '@stacksjs/commerce/splits'

export const PRIORITY_FEE_CENTS: number = Number(DEFAULT_PRIORITY_FEE_CENTS)

export interface PassWaiverOptions {
  active: boolean
  minOrderCents: number
  waiveServiceFee?: boolean
  serviceFeeDiscountPercent?: number
  waivePriorityFee?: boolean
}

export type PricingInput = MarketplacePricingInput & {
  loyaltyDiscountCents?: number
  itemDealsDiscountCents?: number
  passWaiver?: PassWaiverOptions
}

export type OrderPricing = ReturnType<typeof priceOrder>

export function priceOrder(input: PricingInput) {
  const itemDeals = Math.max(0, Math.round(Number(input.itemDealsDiscountCents ?? 0)))
  const loyalty = Math.max(0, Math.round(Number(input.loyaltyDiscountCents ?? 0)))
  const subtotal = input.lines.reduce((total, line) => total + marketplaceLineTotalCents(line), 0)

  const base = (loyalty > 0 || itemDeals > 0)
    ? priceMarketplaceOrder({
        ...input,
        discount: {
          type: 'fixed_amount',
          value: Math.min(subtotal, calculatePromoDiscount(subtotal, input.discount) + loyalty + itemDeals),
        },
      })
    : priceMarketplaceOrder(input)

  const pass = input.passWaiver?.active
    ? computePassFeeSavings({
        active: true,
        fulfilment: input.fulfilment === 'delivery' ? 'delivery' : input.fulfilment === 'dine_in' ? 'dine_in' : 'pickup',
        subtotalCents: base.subtotalCents,
        deliveryFeeCents: base.deliveryFeeCents,
        distanceFeeCents: base.distanceFeeCents,
        serviceFeeCents: base.serviceFeeCents,
        priorityFeeCents: base.priorityFeeCents,
        minOrderCents: input.passWaiver.minOrderCents,
        waiveServiceFee: input.passWaiver.waiveServiceFee,
        serviceFeeDiscountPercent: input.passWaiver.serviceFeeDiscountPercent,
        waivePriorityFee: input.passWaiver.waivePriorityFee,
      })
    : null

  const originalBaseDeliveryFeeCents = Math.max(0, base.deliveryFeeCents - base.distanceFeeCents - base.priorityFeeCents)
  const originalPriorityFeeCents = base.priorityFeeCents

  if (!pass || pass.membershipSavingsCents <= 0) {
    return {
      ...base,
      baseDeliveryFeeCents: originalBaseDeliveryFeeCents,
      itemDealsDiscountCents: itemDeals,
      originalDeliveryFeeCents: base.deliveryFeeCents,
      originalBaseDeliveryFeeCents,
      deliveryFeeSavedCents: 0,
      originalServiceFeeCents: base.serviceFeeCents,
      serviceFeeSavedCents: 0,
      originalPriorityFeeCents,
      priorityFeeSavedCents: 0,
      membershipSavingsCents: 0,
      membershipActive: Boolean(input.passWaiver?.active),
      totalSavingsCents: Math.max(0, base.undiscountedTotalCents - base.totalCents),
    }
  }

  const netSubtotalCents = base.subtotalCents - base.discountCents
  const safeTaxRatePercent = Number.isFinite(input.taxRatePercent) ? Math.max(0, input.taxRatePercent) : 0
  const taxableCents = netSubtotalCents + pass.netDeliveryFeeCents + pass.netServiceFeeCents
  const nextTaxCents = input.taxMode === 'inclusive'
    ? Math.round(taxableCents - taxableCents / (1 + safeTaxRatePercent / 100))
    : Math.round(taxableCents * safeTaxRatePercent / 100)
  const nextTotal = (input.taxMode === 'inclusive' ? taxableCents : taxableCents + nextTaxCents) + base.tipCents + base.storeTipCents
  const deliveryShare = pass.netDeliveryFeeCents + base.tipCents
  const nextSplit = {
    businessCents: netSubtotalCents + base.storeTipCents + (base.merchantDelivery ? deliveryShare : 0),
    courierCents: base.merchantDelivery ? 0 : deliveryShare,
    platformCents: pass.netServiceFeeCents,
  }
  const netBaseDeliveryFeeCents = Math.max(0, pass.netDeliveryFeeCents - base.distanceFeeCents - pass.netPriorityFeeCents)
  const totalSavingsCents = Math.max(0, base.undiscountedTotalCents - nextTotal)
  return {
    ...base,
    taxCents: nextTaxCents,
    deliveryFeeCents: pass.netDeliveryFeeCents,
    baseDeliveryFeeCents: netBaseDeliveryFeeCents,
    serviceFeeCents: pass.netServiceFeeCents,
    priorityFeeCents: pass.netPriorityFeeCents,
    totalCents: nextTotal,
    split: nextSplit,
    undiscountedTotalCents: base.undiscountedTotalCents,
    itemDealsDiscountCents: itemDeals,
    originalDeliveryFeeCents: base.deliveryFeeCents,
    originalBaseDeliveryFeeCents,
    deliveryFeeSavedCents: pass.deliveryFeeSavedCents,
    originalServiceFeeCents: base.serviceFeeCents,
    serviceFeeSavedCents: pass.serviceFeeSavedCents,
    originalPriorityFeeCents,
    priorityFeeSavedCents: pass.priorityFeeSavedCents,
    membershipSavingsCents: pass.membershipSavingsCents,
    membershipActive: true,
    totalSavingsCents,
  }
}

export function platformFeePercent(): number {
  return Number(process.env.PLATFORM_FEE_PERCENT ?? 10)
}

/** Cents as money, for anything a person reads. */
export function formatCents(cents: number, currency = 'usd'): string {
  const symbol = currency === 'eur' ? '€' : '$'
  const amount = (Math.abs(cents) / 100).toFixed(2)

  return `${cents < 0 ? '-' : ''}${symbol}${amount}`
}
