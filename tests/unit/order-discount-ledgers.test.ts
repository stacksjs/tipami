import { describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { orderLoyaltyDiscount, restoreOrderLoyaltyReward, spendOrderLoyaltyReward } from '../../app/Actions/Loyalty/order-redemptions'
import { originalOrderCashCents, separatelyChargedCents, unpaidRevision } from '../../app/Actions/Order/adjustment-charges'
import { factory, refreshDatabase } from '../support/database'

/*
 * What an order owes once something other than its own payment is involved:
 * a punch-card reward spent on it, or a change charged separately after it
 * was paid. Each is a small ledger the order's money paths read, and each is
 * tested here against real rows.
 */

const database = refreshDatabase()

function seedOrder(fields: Record<string, unknown> = {}) {
  const [marketId] = database.seed('markets', [factory.market({ slug: `market-${crypto.randomUUID().slice(0, 8)}` })])
  const [businessId] = database.seed('businesses', [factory.business({ slug: `kitchen-${crypto.randomUUID().slice(0, 8)}`, market_id: marketId })])
  const [customerId] = database.seed('customers', [{ name: 'Buyer', email: `${crypto.randomUUID()}@example.invalid`, avatar: '' }])
  const [orderId] = database.seed('orders', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'PENDING', order_type: 'PICKUP',
    total_amount: 2000, currency: 'USD', checkout_wallet_cents: 0, tracking_token: crypto.randomUUID(), ...fields,
  }])
  return { orderId: orderId!, businessId: businessId!, customerId: customerId! }
}

function card(businessId: number, customerId: number, stamps: number): number {
  return database.seed('loyalty_cards', [{ uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, stamps }])[0]!
}

function cardRow(id: number) {
  return database.connection().query('SELECT stamps, lifetime_redemptions FROM loyalty_cards WHERE id = ?').get(id)
}

describe('a punch-card reward spent on an order', () => {
  test('takes the stamps and records the discount against that order', async () => {
    const { orderId, businessId, customerId } = seedOrder()
    const cardId = card(businessId, customerId, 7)

    expect(await spendOrderLoyaltyReward(orderId, { cardId, stamps: 5, discountCents: 600 })).toBe(true)

    expect(cardRow(cardId)).toEqual({ stamps: 2, lifetime_redemptions: 1 })
    expect(await orderLoyaltyDiscount(orderId)).toBe(600)
  })

  test('is refused when the card no longer holds enough stamps, and nothing is recorded', async () => {
    const { orderId, businessId, customerId } = seedOrder()
    const cardId = card(businessId, customerId, 4)

    expect(await spendOrderLoyaltyReward(orderId, { cardId, stamps: 5, discountCents: 600 })).toBe(false)

    expect(cardRow(cardId)).toEqual({ stamps: 4, lifetime_redemptions: 0 })
    expect(await orderLoyaltyDiscount(orderId)).toBe(0)
  })

  test('cannot be spent twice from one card by two orders racing for the same stamps', async () => {
    const first = seedOrder()
    const second = seedOrder()
    const cardId = card(first.businessId, first.customerId, 5)

    const results = await Promise.all([
      spendOrderLoyaltyReward(first.orderId, { cardId, stamps: 5, discountCents: 600 }),
      spendOrderLoyaltyReward(second.orderId, { cardId, stamps: 5, discountCents: 600 }),
    ])

    expect(results.filter(Boolean)).toHaveLength(1)
    expect(cardRow(cardId)).toEqual({ stamps: 0, lifetime_redemptions: 1 })
  })

  test('comes back exactly once when the order is cancelled', async () => {
    const { orderId, businessId, customerId } = seedOrder()
    const cardId = card(businessId, customerId, 5)
    await spendOrderLoyaltyReward(orderId, { cardId, stamps: 5, discountCents: 600 })

    await restoreOrderLoyaltyReward(orderId)
    await restoreOrderLoyaltyReward(orderId)

    expect(cardRow(cardId)).toEqual({ stamps: 5, lifetime_redemptions: 0 })
    const redemption = database.connection().query('SELECT restored_at FROM order_loyalty_redemptions WHERE order_id = ?').get(orderId) as { restored_at: string | null }
    expect(redemption.restored_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  })

  test('restoring an order that spent nothing changes nothing', async () => {
    const { orderId, businessId, customerId } = seedOrder()
    const cardId = card(businessId, customerId, 3)

    await restoreOrderLoyaltyReward(orderId)

    expect(cardRow(cardId)).toEqual({ stamps: 3, lifetime_redemptions: 0 })
  })
})

describe('changes charged apart from an order\'s own payment', () => {
  function change(orderId: number, fields: Record<string, unknown>) {
    database.seed('order_adjustments', [{ uuid: crypto.randomUUID(), order_id: orderId, kind: 'tip', amount_cents: 0, status: 'applied', payment_reference: '', ...fields }])
  }

  async function ownCash(orderId: number): Promise<number> {
    const [row] = await db.unsafe(`SELECT (${originalOrderCashCents}) AS cents FROM orders WHERE orders.id = ?`, [orderId]).execute() as Array<{ cents: number }>
    return Number(row?.cents)
  }

  test('count only applied changes that carried a charge of their own', async () => {
    const { orderId } = seedOrder({ total_amount: 2900, checkout_wallet_cents: 400 })
    change(orderId, { amount_cents: 300, payment_reference: 'pi_tip' })
    change(orderId, { kind: 'priority', amount_cents: 200, payment_reference: 'pi_priority' })
    // Applied while unpaid: it moved the order's own total, so it is not separate.
    change(orderId, { amount_cents: 100 })
    // Charged and then given back, or never paid: not part of what was charged.
    change(orderId, { amount_cents: 900, status: 'void', payment_reference: 'pi_void' })
    change(orderId, { amount_cents: 800, status: 'pending', payment_reference: 'pi_pending' })
    const other = seedOrder()
    change(other.orderId, { amount_cents: 700, payment_reference: 'pi_other' })

    expect(await separatelyChargedCents(orderId)).toBe(500)
    // 2900 total, less 400 from the wallet, less the 500 charged separately.
    expect(await ownCash(orderId)).toBe(2000)
  })

  test('leave an order with none of them at its total less the wallet', async () => {
    const { orderId } = seedOrder({ total_amount: 1500, checkout_wallet_cents: 250 })

    expect(await separatelyChargedCents(orderId)).toBe(0)
    expect(await ownCash(orderId)).toBe(1250)
  })

  test('give each new unpaid total its own revision, so an intent for an old amount is never reused', async () => {
    const { orderId } = seedOrder()
    expect(await unpaidRevision(orderId)).toBe(0)

    change(orderId, { amount_cents: 100 })
    expect(await unpaidRevision(orderId)).toBe(1)

    change(orderId, { amount_cents: 200, payment_reference: 'pi_paid_change' })
    change(orderId, { amount_cents: 50, status: 'pending' })
    expect(await unpaidRevision(orderId)).toBe(1)

    change(orderId, { kind: 'priority', amount_cents: 200 })
    expect(await unpaidRevision(orderId)).toBe(2)
  })
})
