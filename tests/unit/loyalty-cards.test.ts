import { describe, expect, test } from 'bun:test'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { businessBySlug } from '../../app/Actions/Business/search'
import { buyerLoyaltyOverview, configureLoyaltyProgram, redeemLoyaltyCard } from '../../app/Actions/Loyalty/rewards'
import { recordLoyaltyStamp } from '../../app/Actions/Loyalty/stamps'
import { refreshDatabase } from '../support/database'
import { deliveredOrders, seedKitchens } from '../support/fixtures'

/** Punch cards: presets, stamps and redemption. */

const database = refreshDatabase()

describe('punch cards', () => {
  test('5-stamp loyalty card supports 50% off preset, stamps, and instant redemption', async () => {
    const world = await seedKitchens(database)
    const cfg = await configureLoyaltyProgram('osteria-wupper', {
      targetStamps: 5,
      rewardCents: 0,
      rewardPercent: 50,
    })
    expect(cfg.ok).toBe(true)

    const found = await businessBySlug('osteria-wupper')
    const vm = placeViewModel(found, 'de')
    expect(vm.loyaltyTargetStamps).toBe(5)
    expect(vm.loyaltyRewardPercent).toBe(50)
    expect(vm.loyaltyLabel).toContain('50%')

    for (const orderId of deliveredOrders(database, world.osteriaId, world.customerId, 5)) {
      const res = await recordLoyaltyStamp(orderId)
      expect(res.awarded).toBe(true)
    }

    const overview = await buyerLoyaltyOverview({ visitorToken: '', userId: world.userId }, 'eur')
    const card = overview.cards.find(c => c.businessSlug === 'osteria-wupper')
    expect(card?.stamps).toBe(5)
    expect(card?.rewardPercent).toBe(50)
    expect(card?.readyToRedeem).toBe(true)

    const redeemed = await redeemLoyaltyCard('osteria-wupper', { visitorToken: '', userId: world.userId })
    expect(redeemed.ok).toBe(true)
    if (redeemed.ok) {
      expect(redeemed.rewardPercent).toBe(50)
      expect(redeemed.remainingStamps).toBe(0)
      expect(redeemed.creditCents).toBeGreaterThan(0)
    }
  })
})
