import { describe, expect, test } from 'bun:test'
import { bootAppListeners, dispatchAsync } from '@stacksjs/events'
import { configureLoyaltyProgram, redeemLoyaltyCard } from '../../app/Actions/Loyalty/rewards'
import { reconcileLoyaltyStampRefund, recordLoyaltyStamp } from '../../app/Actions/Loyalty/stamps'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { stampDelivered } from '../../app/Actions/Order/handoff'
import RewardDeliveredOrder from '../../app/Jobs/RewardDeliveredOrder'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()
const visitor = 'stampvisitor12345678'

async function seedShop(target = 3) {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({ slug: 'stamp-shop', name: 'Stamp Shop', is_partner: 1, offers_pickup: 1, market_id: marketId })])
  expect(await configureLoyaltyProgram('stamp-shop', { targetStamps: target, rewardCents: 500, minOrderCents: 1000 })).toMatchObject({ ok: true })
  const customerId = await customerForVisitor(visitor, 'Regular')
  return { businessId: businessId!, customerId: customerId! }
}

/** A paid-for pickup order: 20.00 of food, a 1.00 service fee, no tax. */
function seedOrder(businessId: number, customerId: number, status = 'DELIVERED'): number {
  const [id] = database.seed('orders', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status, order_type: 'PICKUP',
    subtotal_cents: 2000, tax_amount: 0, delivery_fee: 0, service_fee_cents: 100, tip_amount: 0, total_amount: 2100,
    discount_amount: 0, currency: 'usd', delivery_address: '', special_instructions: '',
    tracking_token: crypto.randomUUID().replaceAll('-', '').slice(0, 24),
  }])
  return id!
}

function seedIssue(orderId: number, customerId: number, status: string, approvedCents: number): number {
  const [id] = database.seed('order_issues', [{
    uuid: crypto.randomUUID(), order_id: orderId, customer_id: customerId, category: 'missing_item', affected_items_json: '[]',
    description: '', requested_cents: approvedCents, approved_cents: approvedCents, tax_refund_cents: 0, fee_refund_cents: 0,
    fault_party: 'merchant', resolution_type: 'credit', risk_score: 0, status,
  }])
  return id!
}

function card(businessId: number) {
  return database.connection().query('SELECT stamps FROM loyalty_cards WHERE business_id = ?').get(businessId) as { stamps: number } | null
}

describe('punch-card stamps', () => {
  test('a delivered order stamps the card once, after the delivery commits, through order:delivered', async () => {
    await bootAppListeners()
    const { businessId, customerId } = await seedShop()
    const orderId = seedOrder(businessId, customerId, 'SHIPPED')

    expect(await advanceOrder(orderId, 'DELIVERED')).toMatchObject({ ok: true })
    expect(card(businessId)).toEqual({ stamps: 1 })
    assertDatabaseHas('loyalty_stamps', { order_id: orderId, customer_id: customerId, revoked_at: null })

    // The same delivery announced again, as a retried request would.
    await dispatchAsync('order:delivered', { orderId, businessId, subtotalCents: 2000 })
    await Promise.all([recordLoyaltyStamp(orderId), recordLoyaltyStamp(orderId)])
    expect(card(businessId)).toEqual({ stamps: 1 })
    expect(database.connection().query('SELECT count(*) AS count FROM loyalty_stamps').get()).toEqual({ count: 1 })

    // An order that is not delivered earns nothing.
    expect(await recordLoyaltyStamp(seedOrder(businessId, customerId, 'SHIPPED'))).toMatchObject({ awarded: false })
  })

  test('a delivery whose listener never ran is still rewarded, by the job queued with it', async () => {
    const { businessId, customerId } = await seedShop()
    const orderId = seedOrder(businessId, customerId, 'SHIPPED')
    database.connection().query(`UPDATE orders SET status = 'DELIVERED' WHERE id = ?`).run(orderId)
    await stampDelivered(orderId)
    await stampDelivered(orderId)
    const queued = database.connection().query(`SELECT payload FROM jobs WHERE payload LIKE '%RewardDeliveredOrder%'`).all()
    expect(queued).toHaveLength(1)

    await RewardDeliveredOrder.handle!({ orderId } as never)
    await RewardDeliveredOrder.handle!({ orderId } as never)
    expect(card(businessId)).toEqual({ stamps: 1 })
  })

  test('a full refund takes the stamp back, a partial one does not, and a failed refund gives it back', async () => {
    const { businessId, customerId } = await seedShop()
    const orderId = seedOrder(businessId, customerId)
    await recordLoyaltyStamp(orderId)
    expect(card(businessId)).toEqual({ stamps: 1 })

    seedIssue(orderId, customerId, 'credit_issued', 800)
    await reconcileLoyaltyStampRefund(orderId)
    expect(card(businessId)).toEqual({ stamps: 1 })

    const rest = seedIssue(orderId, customerId, 'refunded', 1200)
    await reconcileLoyaltyStampRefund(orderId)
    expect(card(businessId)).toEqual({ stamps: 0 })
    assertDatabaseHas('loyalty_stamps', { order_id: orderId, reclaimed: 1 })
    await reconcileLoyaltyStampRefund(orderId)
    expect(card(businessId)).toEqual({ stamps: 0 })

    database.connection().query(`UPDATE order_issues SET status = 'refund_failed' WHERE id = ?`).run(rest)
    await reconcileLoyaltyStampRefund(orderId)
    expect(card(businessId)).toEqual({ stamps: 1 })
    assertDatabaseHas('loyalty_stamps', { order_id: orderId, revoked_at: null, reclaimed: 0 })
  })

  test('an order already refunded in full earns no stamp, and a redeemed card is not topped up by a failed refund', async () => {
    const { businessId, customerId } = await seedShop(1)
    const refunded = seedOrder(businessId, customerId)
    seedIssue(refunded, customerId, 'credit_issued', 2000)
    expect(await recordLoyaltyStamp(refunded)).toMatchObject({ awarded: false })

    const orderId = seedOrder(businessId, customerId)
    expect(await recordLoyaltyStamp(orderId)).toMatchObject({ awarded: true, stamps: 1, readyToRedeem: true })
    await configureLoyaltyProgram('stamp-shop', { targetStamps: 1, rewardCents: 500 })
    expect(await redeemLoyaltyCard('stamp-shop', { visitorToken: visitor, userId: null })).toMatchObject({ ok: true, remainingStamps: 0 })

    // The reward is already spent, so there is no stamp left to take back...
    const issue = seedIssue(orderId, customerId, 'refunded', 2000)
    await reconcileLoyaltyStampRefund(orderId)
    expect(card(businessId)).toEqual({ stamps: 0 })
    assertDatabaseHas('loyalty_stamps', { order_id: orderId, reclaimed: 0 })

    // ...and none to give back when that refund fails.
    database.connection().query(`UPDATE order_issues SET status = 'refund_failed' WHERE id = ?`).run(issue)
    await reconcileLoyaltyStampRefund(orderId)
    expect(card(businessId)).toEqual({ stamps: 0 })
  })
})
