import { afterEach, describe, expect, test } from 'bun:test'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { businessBySlug } from '../../app/Actions/Business/search'
import { buyerLoyaltyOverview, configureLoyaltyProgram, redeemLoyaltyCard } from '../../app/Actions/Loyalty/rewards'
import { recordLoyaltyStamp } from '../../app/Actions/Loyalty/stamps'
import { getMarketplaceConfig, invalidateMarketplaceConfigCache, saveMarketplaceConfigOverride } from '../../app/Actions/Config/marketplace'
import { customerForVisitor, linkVisitorToUser } from '../../app/Actions/Visitor/identity'
import { refreshDatabase } from '../support/database'
import { deliveredOrders, seedKitchens } from '../support/fixtures'

/** Punch cards: presets, stamps and redemption. */

const database = refreshDatabase()
afterEach(() => invalidateMarketplaceConfigCache())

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

  test('stamps that ran out are gone: not shown, not spendable, and not counted by the next one', async () => {
    const world = await seedKitchens(database)
    await saveMarketplaceConfigOverride({ loyalty: { stampExpiryDays: 30 } } as never)
    expect((await getMarketplaceConfig()).loyalty.stampExpiryDays).toBe(30)
    await configureLoyaltyProgram('osteria-wupper', { targetStamps: 5, rewardCents: 500 })
    const orders = deliveredOrders(database, world.osteriaId, world.customerId, 6)
    for (const orderId of orders.slice(0, 5))
      await recordLoyaltyStamp(orderId)
    database.connection().query('UPDATE loyalty_cards SET updated_at = ?').run(new Date(Date.now() - 31 * 86_400_000).toISOString())

    const buyer = { visitorToken: '', userId: world.userId }
    const card = async () => (await buyerLoyaltyOverview(buyer, 'eur')).cards[0]
    expect(await card()).toMatchObject({ stamps: 0, readyToRedeem: false })
    expect(await redeemLoyaltyCard('osteria-wupper', buyer)).toMatchObject({ ok: false, status: 409 })

    expect(await recordLoyaltyStamp(orders[5]!)).toMatchObject({ awarded: true, stamps: 1 })
    expect(await card()).toMatchObject({ stamps: 1, readyToRedeem: false })
  })

  test('someone with a guest card and an account card redeems the full one', async () => {
    const world = await seedKitchens(database)
    await configureLoyaltyProgram('osteria-wupper', { targetStamps: 3, rewardCents: 500 })
    const visitorToken = 'loyaltyguestbrowser1234'
    const guestId = (await customerForVisitor(visitorToken, 'Guest'))!
    for (const orderId of deliveredOrders(database, world.osteriaId, world.customerId, 1))
      await recordLoyaltyStamp(orderId)
    for (const orderId of deliveredOrders(database, world.osteriaId, guestId, 3))
      await recordLoyaltyStamp(orderId)
    await linkVisitorToUser(world.userId, visitorToken)

    expect(await redeemLoyaltyCard('osteria-wupper', { visitorToken, userId: world.userId })).toMatchObject({ ok: true, creditCents: 500, remainingStamps: 0 })
  })
})
