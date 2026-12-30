import { describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { linkBundleAddOnOrder } from '../../app/Actions/Order/bundle'
import { buyersShareInstrumentOrAddress } from '../../app/Actions/Order/buyer-identity'
import { inviteReferredRestaurant, merchantReferralSummary, qualifyMerchantReferral } from '../../app/Actions/Merchant/referrals'
import { submitPartnerInquiry } from '../../app/Actions/Merchant/inquiries'
import { refreshDatabase } from '../support/database'
import { seedMarketAndBusiness, seedUser, seedCustomer, seedKitchens } from '../support/fixtures'

/** Restaurant referrals and bundle add-ons, and the self-dealing they refuse. */

const database = refreshDatabase()

describe('referrals and bundles', () => {
  test('a missing buyer on either side provides no evidence of self-referral', async () => {
    expect(await buyersShareInstrumentOrAddress([], [1])).toBe(false)
    expect(await buyersShareInstrumentOrAddress([1], [])).toBe(false)
  })

  test('merchant referral blocks self-referrals', async () => {
    const { businessId } = seedMarketAndBusiness(database, 'ref-cafe')
    // Named by its slug, as the route does. Passing the id found no business
    // at all, so the refusal used to be a 404 that never reached this rule.
    const selfInvite = await inviteReferredRestaurant('ref-cafe', {
      referredBusinessId: businessId,
      referredBusinessName: 'Ref Cafe',
    })
    expect(selfInvite).toEqual({ ok: false, status: 422, reason: 'A restaurant cannot refer itself.' })
    expect(await database.connection().query('SELECT COUNT(*) AS count FROM merchant_referrals').get()).toEqual({ count: 0 })
  })

  test('bundle add-on rejects self-bundling', async () => {
    const { marketId, businessId } = seedMarketAndBusiness(database, 'bun-shop')
    const userId = await seedUser('buyer@tipami.test', 'Buyer')
    const custId = await seedCustomer('buyer@tipami.test', userId, 'Buyer')
    const order = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), customer_id: Number(custId), business_id: businessId, market_id: marketId,
      status: 'PENDING', order_type: 'DELIVERY', total_amount: 2000, delivery_fee: 400, currency: 'usd',
    } as never).returning('id').executeTakeFirstOrThrow()

    const selfLink = await linkBundleAddOnOrder(Number(order.id), Number(order.id), { visitorToken: null, userId })
    expect(selfLink.ok).toBe(false)
  })

  test('restaurant-to-restaurant referral program creates share code, tracks invite, and qualifies on first order', async () => {
    const world = await seedKitchens(database)
    const summary = await merchantReferralSummary('osteria-wupper')
    expect(summary).not.toBeNull()
    expect(summary!.shareCode).toMatch(/^TIPAMI-/)
    expect(summary!.bonusCents).toBe(5000)

    const invite = await inviteReferredRestaurant('osteria-wupper', {
      referredBusinessName: 'Bäckerei Morgenrot',
      referredBusinessId: world.bakeryId,
    })
    expect(invite.ok).toBe(true)

    // Partner inquiry with share code links cleanly
    const inquiry = await submitPartnerInquiry({
      businessName: 'Cafe Nordstadt',
      businessType: 'cafe',
      city: 'Wuppertal',
      contactName: 'Anna Weber',
      contactEmail: 'anna@nordstadt.invalid',
      referralCode: summary!.shareCode,
    })
    expect(inquiry.ok).toBe(true)
    if (inquiry.ok)
      expect(inquiry.inquiry.referralMatched).toBe(true)

    // First completed order qualifies the referral and unlocks dual-sided bonus
    const qualified = await qualifyMerchantReferral(world.bakeryId, 9001)
    expect(qualified.qualified).toBe(true)
    expect(qualified.bonusCents).toBe(5000)

    const after = await merchantReferralSummary('osteria-wupper')
    expect(after!.qualifiedCount).toBe(1)
    expect(after!.totalEarnedCents).toBe(5000)
  })
})
