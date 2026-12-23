import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { orderLedgerShares } from '@stacksjs/commerce/marketplace-pricing'
import { compileScreenSource } from '@stacksjs/stx/native'
import { priceOrder } from '../../app/Actions/Order/pricing'
import { connectAllocation } from '../../app/Actions/Payment/order-connect'
import { computePassFeeSavings } from '../../app/Shared/order-offers'
import { cartHandlers } from '../../resources/functions/cart'
import { newFlow } from '../../resources/lib/cart/core'

const ROOT = process.cwd()

function signal<T>(initial: T) {
  let value = initial
  const fn = (() => value) as { (): T, set: (next: T) => void }
  fn.set = (next: T) => { value = next }
  return fn
}

describe('Reconcile priority, distance, and Co-op Pass savings (#406)', () => {
  test('computePassFeeSavings separates base delivery, distance, and priority without double-counting or dropping excluded priority', () => {
    // base = 299, distance = 150, priority = 299 -> aggregate delivery = 748
    const excluded = computePassFeeSavings({
      active: true,
      fulfilment: 'delivery',
      subtotalCents: 3000,
      deliveryFeeCents: 748,
      distanceFeeCents: 150,
      serviceFeeCents: 300,
      priorityFeeCents: 299,
      minOrderCents: 1500,
      waiveServiceFee: true,
      serviceFeeDiscountPercent: 50,
      waivePriorityFee: false,
    })

    expect(excluded.deliveryFeeSavedCents).toBe(299)
    expect(excluded.priorityFeeSavedCents).toBe(0)
    expect(excluded.serviceFeeSavedCents).toBe(150)
    expect(excluded.membershipSavingsCents).toBe(449)
    expect(excluded.netPriorityFeeCents).toBe(299)
    expect(excluded.netDeliveryFeeCents).toBe(449) // distance 150 + priority 299

    const covered = computePassFeeSavings({
      active: true,
      fulfilment: 'delivery',
      subtotalCents: 3000,
      deliveryFeeCents: 748,
      distanceFeeCents: 150,
      serviceFeeCents: 300,
      priorityFeeCents: 299,
      minOrderCents: 1500,
      waiveServiceFee: true,
      serviceFeeDiscountPercent: 50,
      waivePriorityFee: true,
    })

    expect(covered.deliveryFeeSavedCents).toBe(299)
    expect(covered.priorityFeeSavedCents).toBe(299)
    expect(covered.serviceFeeSavedCents).toBe(150)
    expect(covered.membershipSavingsCents).toBe(748)
    expect(covered.netPriorityFeeCents).toBe(0)
    expect(covered.netDeliveryFeeCents).toBe(150) // distance only
  })

  test('priceOrder reconciles fees, tax, Connect allocation, and total savings in both tax modes and both priority waiver settings', () => {
    for (const taxMode of ['exclusive', 'inclusive'] as const) {
      for (const waivePriorityFee of [false, true]) {
        const priced = priceOrder({
          lines: [{ productId: 1, name: 'Rigatoni', unitPriceCents: 1800, quantity: 2, modifiers: [] }],
          fulfilment: 'delivery',
          distanceMeters: 4500,
          taxRatePercent: 9,
          taxMode,
          platformFeePercent: 10,
          tipCents: 400,
          storeTipCents: 200,
          deliverySpeed: 'priority',
          discount: { type: 'fixed_amount', value: 200 },
          passWaiver: {
            active: true,
            minOrderCents: 1500,
            waiveServiceFee: true,
            serviceFeeDiscountPercent: 50,
            waivePriorityFee,
          },
        })

        expect(priced.distanceFeeCents).toBeGreaterThan(0)
        expect(priced.originalBaseDeliveryFeeCents).toBeGreaterThan(0)
        expect(priced.originalPriorityFeeCents).toBeGreaterThan(0)
        expect(priced.deliveryFeeCents).toBe(priced.baseDeliveryFeeCents + priced.distanceFeeCents + priced.priorityFeeCents)
        expect(priced.originalDeliveryFeeCents).toBe(
          priced.originalBaseDeliveryFeeCents + priced.distanceFeeCents + priced.originalPriorityFeeCents,
        )

        if (waivePriorityFee) {
          expect(priced.priorityFeeCents).toBe(0)
          expect(priced.priorityFeeSavedCents).toBe(priced.originalPriorityFeeCents)
          expect(priced.deliveryFeeCents).toBe(priced.distanceFeeCents)
        }
        else {
          expect(priced.priorityFeeCents).toBe(priced.originalPriorityFeeCents)
          expect(priced.priorityFeeSavedCents).toBe(0)
          expect(priced.deliveryFeeCents).toBe(priced.distanceFeeCents + priced.priorityFeeCents)
        }

        // Total savings banner must match the exact undiscounted-to-final total delta.
        expect(priced.totalSavingsCents).toBe(priced.undiscountedTotalCents - priced.totalCents)
        expect(priced.membershipSavingsCents).toBe(
          priced.deliveryFeeSavedCents + priced.serviceFeeSavedCents + priced.priorityFeeSavedCents,
        )

        // Ledger shares and Connect allocation must conserve every cent.
        const shares = orderLedgerShares(priced)
        expect(shares.reduce((sum, row) => sum + row.cents, 0)).toBe(priced.totalCents)
        const allocation = connectAllocation(priced, 0)
        expect(allocation).not.toBeNull()
        expect(allocation!.total_cents).toBe(priced.totalCents)
        expect(
          allocation!.merchant_cents + allocation!.platform_cents + allocation!.courier_cents + allocation!.tax_cents,
        ).toBe(priced.totalCents)
      }
    }
  })

  test('promo-only totalSavingsCents reflects the full total reduction (e.g. $2.00 promo + $0.20 service fee = $2.20)', () => {
    const priced = priceOrder({
      lines: [{ productId: 1, name: 'Pasta', unitPriceCents: 2000, quantity: 1, modifiers: [] }],
      fulfilment: 'pickup',
      taxRatePercent: 0,
      taxMode: 'exclusive',
      platformFeePercent: 10,
      tipCents: 0,
      discount: { type: 'fixed_amount', value: 200 },
    })

    expect(priced.discountCents).toBe(200)
    expect(priced.undiscountedTotalCents).toBe(2200)
    expect(priced.totalCents).toBe(1980)
    expect(priced.totalSavingsCents).toBe(220)
  })

  test('web cart helpers separate base delivery strikethrough and credit Co-op Pass only when a fee was waived', () => {
    const quote = signal<any>(priceOrder({
      lines: [{ productId: 1, name: 'Rigatoni', unitPriceCents: 1800, quantity: 2, modifiers: [] }],
      fulfilment: 'delivery',
      distanceMeters: 4500,
      taxRatePercent: 9,
      taxMode: 'exclusive',
      platformFeePercent: 10,
      tipCents: 0,
      deliverySpeed: 'priority',
      discount: { type: 'fixed_amount', value: 200 },
      passWaiver: {
        active: true,
        minOrderCents: 1500,
        waiveServiceFee: true,
        serviceFeeDiscountPercent: 50,
        waivePriorityFee: false,
      },
    }))

    const handlers = cartHandlers({
      slug: 'nonna-pia',
      menu: signal<any>({ business: { currency: 'usd', name: 'Nonna Pia' }, categories: [] }),
      cart: signal<any[]>([]),
      cartOpen: signal(true),
      config: signal(null),
      checkout: signal<any>({ fulfilment: 'delivery', tipCents: 0, tipPercent: 0, note: '', gift: '', giftTo: '', dropoffOption: 'door', instructions: '', phone: '', speed: 'priority', promo: '', promoError: '', storeTip: false, autonomousDelivery: false, payment: 'card', walletCredit: false, useLoyaltyReward: false, placing: false, quoting: false, timingLoading: false, scheduledFor: null }),
      addresses: signal([]),
      quote,
      placed: signal(null),
      cartError: signal(''),
      reorderUnavailable: signal([]),
      flow: signal(newFlow()),
      doorPhotos: signal([]),
    })

    // Base fee is 0 (waived); strikethrough shows ONLY original base delivery (never combined with distance + priority).
    expect(handlers.baseDeliveryCents()).toBe(0)
    expect(handlers.originalBaseDeliveryCents()).toBe(quote().originalBaseDeliveryFeeCents)
    expect(handlers.originalBaseDeliveryCents()).toBeLessThan(quote().originalDeliveryFeeCents)
    expect(handlers.originalPriorityFeeCents()).toBe(quote().originalPriorityFeeCents)
    expect(handlers.cartTotalSavingsCents()).toBe(quote().undiscountedTotalCents - quote().totalCents)
    expect(handlers.savingLabel()).toContain('Co-op Pass')
    expect(handlers.savingSubtext()).toContain('Co-op Pass')

    // When Co-op Pass is active below minimum and only a promo saves money, do not credit Co-op Pass.
    quote.set(priceOrder({
      lines: [{ productId: 1, name: 'Espresso', unitPriceCents: 1000, quantity: 1, modifiers: [] }],
      fulfilment: 'pickup',
      taxRatePercent: 0,
      taxMode: 'exclusive',
      platformFeePercent: 10,
      tipCents: 0,
      discount: { type: 'fixed_amount', value: 200 },
      passWaiver: {
        active: true,
        minOrderCents: 2000,
        waiveServiceFee: true,
        serviceFeeDiscountPercent: 50,
        waivePriorityFee: true,
      },
    }))
    expect(quote().membershipActive).toBe(true)
    expect(quote().membershipSavingsCents).toBe(0)
    expect(handlers.cartTotalSavingsCents()).toBe(220)
    expect(handlers.savingLabel()).not.toContain('Co-op Pass')
    expect(handlers.savingSubtext()).not.toContain('Co-op Pass')
  })

  test('web and native checkout templates display base delivery, priority waiver, and inclusive tax clearly', async () => {
    const webSource = readFileSync(join(ROOT, 'resources/partials/place-body.stx'), 'utf8')
    expect(webSource).toContain('originalBaseDeliveryCents()')
    expect(webSource).not.toContain('quote().originalDeliveryFeeCents')
    expect(webSource).toContain('originalPriorityFeeCents()')
    expect(webSource).toContain("quote().taxMode === 'inclusive'")
    expect(webSource).toContain("t('native.checkout.included_tax')")

    const checkoutPath = join(ROOT, 'resources/native/Checkout.stx')
    const nativeSource = readFileSync(checkoutPath, 'utf8')
    expect(nativeSource).toContain('baseDeliveryCents()')
    expect(nativeSource).toContain('originalBaseDeliveryCents()')
    expect(nativeSource).toContain('originalPriorityFeeCents()')

    const compiled = await compileScreenSource(nativeSource, checkoutPath, {
      root: ROOT,
      componentsDir: join(ROOT, 'resources/components'),
    })
    expect(compiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')).toEqual([])
    const serialized = JSON.stringify(compiled.document)
    expect(serialized).toContain('native-checkout-delivery')
    expect(serialized).toContain('native-checkout-distance')
    expect(serialized).toContain('native-checkout-priority')
    expect(serialized).toContain('native-checkout-saving')
  }, 60_000)
})
