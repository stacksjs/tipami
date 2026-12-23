import { describe, expect, test } from 'bun:test'
import { confirmMembershipCheckout } from '../../app/Actions/Loyalty/membership-pass'
import { priceOrder } from '../../app/Actions/Order/pricing'
import { connectAllocation } from '../../app/Actions/Payment/order-connect'
import { refreshDatabase } from '../support/database'
import { seedUser } from '../support/fixtures'

/** The Co-op Pass at checkout: what it waives, the tax and split it leaves, and that only the account that paid can switch it on. */

refreshDatabase()

describe('the Co-op Pass at checkout', () => {
  test('priceOrder with Membership Pass recalculates tax and split so Connect allocation succeeds', () => {
    const pricing = priceOrder({
      lines: [{ unitPriceCents: 2400, quantity: 1, modifiers: [] }],
      fulfilment: 'delivery',
      distanceMeters: 2500,
      taxRatePercent: 8.5,
      taxMode: 'exclusive',
      platformFeePercent: 10,
      tipCents: 400,
      storeTipCents: 100,
      merchantDelivery: false,
      deliverySpeed: 'priority',
      passWaiver: {
        active: true,
        minOrderCents: 1500,
        waiveServiceFee: true,
        serviceFeeDiscountPercent: 100,
        waivePriorityFee: true,
      },
    })

    expect(pricing.membershipSavingsCents).toBeGreaterThan(0)
    expect(pricing.split.platformCents).toBe(pricing.serviceFeeCents)
    const alloc = connectAllocation(pricing, 0)
    expect(alloc).not.toBeNull()
    expect(alloc!.merchant_cents + alloc!.platform_cents + alloc!.courier_cents + alloc!.tax_cents).toBe(pricing.totalCents)
  })

  test('a buyer cannot switch a Co-op Pass on by naming a Checkout Session Tipami did not open for them', async () => {
    const userA = await seedUser('pass-a@tipami.test')
    const confirmed = await confirmMembershipCheckout(userA, 'cs_test_someoneelsessession', {
      createCheckout: async () => { throw new Error('unused') },
      retrieveCheckout: async () => { throw new Error('must not reach Stripe') },
      retrieveSubscription: async () => { throw new Error('must not reach Stripe') },
      cancelAtPeriodEnd: async () => { throw new Error('unused') },
      cancelNow: async () => { throw new Error('unused') },
    })
    expect(confirmed).toMatchObject({ ok: false, status: 422 })
  })
})
