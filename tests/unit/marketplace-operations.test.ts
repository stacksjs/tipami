import { describe, expect, setSystemTime, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { getMarketplaceConfig, saveMarketplaceConfigOverride, invalidateMarketplaceConfigCache, saveBusinessFeatureSettings } from '../../app/Actions/Config/marketplace'
import { runMarketplaceHousekeeping } from '../../app/Actions/Maintenance/housekeeping'
import { escalateUnacknowledgedOrders } from '../../app/Actions/Merchant/kitchen-ops'
import { inviteReferredRestaurant, qualifyMerchantReferral } from '../../app/Actions/Merchant/referrals'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { runSqliteMaintenance } from '../../app/Jobs/MaintainSqliteDatabase'
import { qrDataUri } from '../../resources/functions/qr'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { businessBySlug } from '../../app/Actions/Business/search'
import { businessSurplusReservations, createSurplusBag, redeemSurplusReservation, reserveSurplusBag } from '../../app/Actions/Business/surplus'
import { syncRecurringSurplusBags } from '../../app/Actions/Business/surplus-schedule'
import { configureLoyaltyProgram, previewCheckoutLoyaltyDiscount } from '../../app/Actions/Loyalty/rewards'
import { recordLoyaltyStamp } from '../../app/Actions/Loyalty/stamps'
import { assertDatabaseHas, refreshDatabase } from '../support/database'
import { seedMarketAndBusiness, seedUser, seedCustomer, deliveredOrders, seedKitchens } from '../support/fixtures'

/** Operating the marketplace: config overrides and their bounds, per-business features, kitchen escalation, housekeeping, database maintenance and the job registry. */

const database = refreshDatabase()

describe('running the marketplace', () => {
  test('marketplace config overrides clamp out-of-range values', async () => {
    await saveMarketplaceConfigOverride({
      loyalty: { defaultTargetStamps: 999, defaultRewardPercent: 150, stampExpiryDays: -5 },
      surplus: { minDiscountPercent: 5, maxQuantityPerReservation: 5000 },
    } as never)
    const cfg = await getMarketplaceConfig()
    expect(cfg.loyalty.defaultTargetStamps).toBeLessThanOrEqual(50)
    expect(cfg.loyalty.defaultRewardPercent).toBeLessThanOrEqual(100)
    expect(cfg.loyalty.stampExpiryDays).toBeGreaterThanOrEqual(0)
    expect(cfg.surplus.maxQuantityPerReservation).toBeLessThanOrEqual(50)
  })

  test('escalateUnacknowledgedOrders ignores future scheduled orders and unpaid checkouts', async () => {
    const { marketId, businessId } = seedMarketAndBusiness(database, 'esc-cafe')
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const twoHoursLater = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

    const futureOrder = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), business_id: businessId, market_id: marketId,
      status: 'PENDING', order_type: 'PICKUP', total_amount: 1500, currency: 'usd',
      created_at: tenMinAgo, scheduled_for: twoHoursLater, requires_checkout_payment: 0,
    } as never).returning('id').executeTakeFirstOrThrow()

    const unpaidOrder = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), business_id: businessId, market_id: marketId,
      status: 'PENDING', order_type: 'PICKUP', total_amount: 1500, currency: 'usd',
      created_at: tenMinAgo, requires_checkout_payment: 1, checkout_wallet_cents: 0,
    } as never).returning('id').executeTakeFirstOrThrow()

    const readyOrder = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), business_id: businessId, market_id: marketId,
      status: 'PENDING', order_type: 'PICKUP', total_amount: 1500, currency: 'usd',
      created_at: tenMinAgo, requires_checkout_payment: 0,
    } as never).returning('id').executeTakeFirstOrThrow()

    const { escalatedOrderIds } = await escalateUnacknowledgedOrders()
    expect(escalatedOrderIds).toContain(Number(readyOrder.id))
    expect(escalatedOrderIds).not.toContain(Number(futureOrder.id))
    expect(escalatedOrderIds).not.toContain(Number(unpaidOrder.id))
  })

  test('marketplace housekeeping expires stale waitlist, abandoned groups, surplus holds, and lapsed passes', async () => {
    const { businessId } = seedMarketAndBusiness(database, 'hk-diner')
    const userId = await seedUser('hk@tipami.test', 'HK User')
    const custId = await seedCustomer('hk@tipami.test', userId, 'HK User')

    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    const twentyMinAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString()

    await db.insertInto('waitlist_entries').values({
      uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'Late Guest', status: 'notified', notified_at: twentyMinAgo,
    } as never).execute()
    // Nobody ever called the first of these. The second is still in line.
    const [forgotten, inLine] = database.seed('waitlist_entries', [
      { uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'Forgotten', status: 'waiting', created_at: twoDaysAgo },
      { uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'In Line', status: 'waiting', created_at: twentyMinAgo },
    ])
    await db.insertInto('group_orders').values({
      uuid: crypto.randomUUID(), code: 'OLDGRP1', host_name: 'Host', status: 'open', business_id: businessId, created_at: twoDaysAgo,
    } as never).execute()
    const bag = await db.insertInto('surplus_bags').values({
      uuid: crypto.randomUUID(), business_id: businessId, title: 'Old Bag', original_price_cents: 1500, rescue_price_cents: 500,
      quantity_total: 2, quantity_remaining: 1, pickup_start: '18:00', pickup_end: '19:00', is_active: 0,
    } as never).returning('id').executeTakeFirstOrThrow()
    await db.insertInto('surplus_reservations').values({
      uuid: crypto.randomUUID(), surplus_bag_id: Number(bag.id), customer_id: Number(custId), quantity: 1, total_cents: 500,
      pickup_code: 'OLD123', status: 'reserved', created_at: twoDaysAgo,
    } as never).execute()
    await db.insertInto('membership_passes').values({
      uuid: crypto.randomUUID(), user_id: Number(userId), customer_id: Number(custId), status: 'active', current_period_end: twoDaysAgo,
    } as never).execute()

    const summary = await runMarketplaceHousekeeping()
    expect(summary).toEqual({
      waitlistNoShows: 1,
      expiredWaitlistEntries: 1,
      expiredGroupOrders: 1,
      expiredSurplusReservations: 1,
      expiredMembershipPasses: 1,
      prunedCourierPings: 0,
      expiredClaims: 0,
    })
    assertDatabaseHas('waitlist_entries', { id: forgotten, status: 'cancelled' })
    assertDatabaseHas('waitlist_entries', { id: inLine, status: 'waiting' })
  })

  test('runSqliteMaintenance executes PRAGMA optimize and WAL checkpoint cleanly', async () => {
    const result = await runSqliteMaintenance()
    expect(result.optimized).toBe(true)
    expect(result.checkpointed).toBe(true)
    expect(result.backupPath).toBeNull()
  })

  test('every job under app/Jobs exports a valid Job instance', async () => {
    const jobsDir = join(process.cwd(), 'app/Jobs')
    const files = readdirSync(jobsDir).filter(f => f.endsWith('.ts'))
    expect(files.length).toBeGreaterThanOrEqual(14)
    for (const file of files) {
      const mod = await import(join(jobsDir, file))
      expect(mod.default).toBeDefined()
      expect(typeof mod.default.name).toBe('string')
      expect(typeof mod.default.handle).toBe('function')
    }
  })

  test('marketplace config overrides, per-business feature toggles, QR pickup redemption, recurring bags, checkout stamp discount, and dual-sided B2B ledger credits all work', async () => {
    invalidateMarketplaceConfigCache()
    const world = await seedKitchens(database)

    // 1. Runtime marketplace config override enforces stricter 50% min rescue discount
    const updatedCfg = await saveMarketplaceConfigOverride({
      surplus: {
        minDiscountPercent: 50,
        minOriginalPriceCents: 300,
        minRescuePriceCents: 100,
        maxQuantityPerReservation: 5,
        defaultPickupStart: '19:30',
        defaultPickupEnd: '21:00',
        autoExpirePastWindow: true,
      },
    })
    expect(updatedCfg.surplus.minDiscountPercent).toBe(50)
    expect((await getMarketplaceConfig()).surplus.minDiscountPercent).toBe(50)

    const tooSmallDiscount = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Small discount bag',
      originalPriceCents: 1000,
      rescuePriceCents: 700,
      quantityTotal: 2,
    })
    expect(tooSmallDiscount.ok).toBe(false)

    // 2. Recurring rescue bag + reservation + merchant QR/code pickup redemption + scheduler republish
    const pickupDay = new Date('2026-12-03T16:00:00Z')
    const recurring = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Daily Sourdough Rescue Bag',
      originalPriceCents: 1600,
      rescuePriceCents: 500,
      quantityTotal: 1,
      pickupStart: '17:00',
      pickupEnd: '23:55',
      isRecurring: true,
      recurringDays: [0, 1, 2, 3, 4, 5, 6],
    }, pickupDay)
    expect(recurring.ok).toBe(true)
    if (!recurring.ok)
      return

    const reserved = await reserveSurplusBag(recurring.bag.id, { visitorToken: 'v-qr', userId: world.userId }, 1, undefined, pickupDay)
    expect(reserved.ok).toBe(true)
    if (!reserved.ok)
      return

    const listResv = await businessSurplusReservations('baeckerei-morgenrot')
    expect(listResv.some(r => r.pickupCode === reserved.reservation.pickupCode)).toBe(true)

    setSystemTime(pickupDay)
    try {
      const pickedUp = await redeemSurplusReservation('baeckerei-morgenrot', reserved.reservation.pickupCode, world.userId)
      expect(pickedUp.ok).toBe(true)
      if (pickedUp.ok)
        expect(pickedUp.reservation.status).toBe('picked_up')

      const dupPickup = await redeemSurplusReservation('baeckerei-morgenrot', reserved.reservation.pickupCode, world.userId)
      expect(dupPickup.ok).toBe(false)
    }
    finally {
      setSystemTime()
    }

    // Simulate next morning for scheduler republish
    await db.unsafe('UPDATE surplus_bags SET is_active = 0, updated_at = ? WHERE id = ?', ['2026-01-01T00:00:00Z', recurring.bag.id]).execute()
    const synced = await syncRecurringSurplusBags(new Date('2026-12-04T16:00:00Z'))
    expect(synced.republished).toBeGreaterThanOrEqual(1)

    // 3. A 50%-off loyalty preview leaves the buyer's stamps available.
    await configureLoyaltyProgram('osteria-wupper', { targetStamps: 5, rewardCents: 0, rewardPercent: 50 })
    for (const orderId of deliveredOrders(database, world.osteriaId, world.customerId, 5))
      await recordLoyaltyStamp(orderId)

    const preview = await previewCheckoutLoyaltyDiscount('osteria-wupper', { visitorToken: '', userId: world.userId }, 3600)
    expect(preview.eligible).toBe(true)
    expect(preview.discountCents).toBe(1800)

    const afterPreview = await previewCheckoutLoyaltyDiscount('osteria-wupper', { visitorToken: '', userId: world.userId }, 3600)
    expect(afterPreview.stamps).toBe(5)

    // 4. Per-business feature toggle hides loyalty and story cleanly on placeViewModel
    await saveBusinessFeatureSettings('osteria-wupper', { loyaltyEnabled: false, storyEnabled: false, rescueBagsEnabled: false })
    const hiddenDetail = await businessBySlug('osteria-wupper')
    expect(hiddenDetail?.loyaltyProgram).toBeNull()
    expect(hiddenDetail?.story).toBeNull()
    expect(placeViewModel(hiddenDetail, 'de').rescueBagsEnabled).toBe(false)

    // 5. Dual-sided B2B restaurant referral books real ledger_entries for both kitchens
    await inviteReferredRestaurant('osteria-wupper', {
      referredBusinessName: 'Bäckerei Morgenrot',
      referredBusinessId: world.bakeryId,
    })
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: world.bakeryId,
      customer_id: world.customerId,
      order_type: 'PICKUP',
      subtotal_cents: 3200,
      total_amount: 3200,
      currency: 'eur',
      status: 'DELIVERED',
    }])
    const qual = await qualifyMerchantReferral(world.bakeryId, orderId!, 3200)
    expect(qual.qualified).toBe(true)
    expect(qual.ledgerCredited).toBe(true)

    const ledgerRows = await db.unsafe(
      'SELECT party_id, amount_cents, kind FROM ledger_entries WHERE order_id = ? AND party_type = ? ORDER BY party_id ASC',
      [orderId!, 'business'],
    ).execute() as unknown as Array<{ party_id: number, amount_cents: number, kind: string }>
    expect(ledgerRows).toHaveLength(2)
    expect(ledgerRows.every(r => r.kind === 'adjustment' && r.amount_cents === 5000)).toBe(true)
  })

  test('qrDataUri generates scannable SVG data URIs', () => {
    expect(qrDataUri('')).toBe('')
    const uri = qrDataUri('R-4F2A')
    expect(uri.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(decodeURIComponent(uri)).toContain('<svg')
  })
})
