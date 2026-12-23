import { describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { proposeSubstitution, respondToSubstitution } from '../../app/Actions/Order/substitutions'
import { decideAdminOrderIssue, reportOrderIssue } from '../../app/Actions/Order/issues'
import { factory, refreshDatabase } from '../support/database'
import { seedMarketAndBusiness, seedUser, seedCustomer } from '../support/fixtures'

/** Substitutions and issue credits that cannot be turned into free money. */

const database = refreshDatabase()

describe('substitutions and issue credits', () => {
  test('substitution rejects positive-delta swaps, duplicate proposals, and cancelled orders', async () => {
    const { marketId, businessId } = seedMarketAndBusiness(database, 'sub-kitchen')
    const userId = await seedUser('sub-buyer@tipami.test', 'Buyer')
    const custId = await seedCustomer('sub-buyer@tipami.test', userId, 'Buyer')
    const [cheapId, priceyId] = database.seed('products', [
      factory.product({ business_id: businessId, name: 'Soup', price: 1000 }),
      factory.product({ business_id: businessId, name: 'Steak', price: 3000 }),
    ])
    const order = await db.insertInto('orders').values({
      uuid: crypto.randomUUID(), customer_id: Number(custId), business_id: businessId, market_id: marketId,
      status: 'PROCESSING', order_type: 'DELIVERY', subtotal_cents: 2000, total_amount: 2000, currency: 'usd', tracking_token: 'sub-tok-01',
    } as never).returning('id').executeTakeFirstOrThrow()
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: Number(order.id), customer_id: Number(custId), amount: 2000, currency: 'usd',
      transaction_id: 'pi_subguard1', payment_provider: 'stripe', method: 'creditCard', status: 'succeeded',
    }])
    const line = await db.insertInto('order_items').values({
      order_id: Number(order.id), product_id: Number(cheapId), product_name: 'Soup', quantity: 1, price: 1000,
    } as never).returning('id').executeTakeFirstOrThrow()
    database.seed('order_items', [{ order_id: Number(order.id), product_id: Number(cheapId), product_name: 'Soup to go', quantity: 1, price: 1000 }])

    const up = await proposeSubstitution({ businessSlug: 'sub-kitchen', orderId: Number(order.id), orderItemId: Number(line.id), replacementProductId: Number(priceyId) })
    expect(up.ok).toBe(false)

    const rem1 = await proposeSubstitution({ businessSlug: 'sub-kitchen', orderId: Number(order.id), orderItemId: Number(line.id), replacementProductId: null })
    expect(rem1.ok).toBe(true)
    if (!rem1.ok)
      throw new Error(rem1.reason)
    const rem2 = await proposeSubstitution({ businessSlug: 'sub-kitchen', orderId: Number(order.id), orderItemId: Number(line.id), replacementProductId: null })
    expect(rem2.ok).toBe(false)

    await db.updateTable('orders').set({ status: 'CANCELLED' } as never).where('id', '=', Number(order.id)).execute()
    const res = await respondToSubstitution('sub-tok-01', { visitorToken: null, userId }, rem1.substitution.uuid, true)
    expect(res.ok).toBe(false)
  })

  test('blocks self-serve issue credits and free substitution credits on unpaid orders', async () => {
    const bizId = seedMarketAndBusiness(database, 'unpaid-r2').businessId
    const [prodId] = database.seed('products', [factory.product({ business_id: bizId, name: 'Tacos', price: 1500 })])
    const userId = await seedUser('unpaid-buyer@tipami.test')
    const customerId = await seedCustomer('unpaid-buyer@tipami.test', userId)

    const [unpaidOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      customer_id: customerId,
      status: 'DELIVERED',
      order_type: 'DINE_IN',
      subtotal_cents: 1500,
      total_amount: 1500,
      currency: 'usd',
      requires_checkout_payment: 1,
      checkout_wallet_cents: 0,
      tracking_token: 'aaaa1111bbbb2222cccc3333',
    }])
    const [itemId] = database.seed('order_items', [{
      order_id: unpaidOrderId,
      product_id: prodId,
      product_name: 'Tacos',
      price: 1500,
      quantity: 1,
    }])

    const issueRes = await reportOrderIssue('aaaa1111bbbb2222cccc3333', { visitorToken: null, userId }, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: Number(itemId), quantity: 1 }],
      preferCredit: true,
    })
    expect(issueRes).toMatchObject({ ok: false, status: 409 })

    await db.updateTable('orders').set({ status: 'PENDING' } as never).where('id', '=', Number(unpaidOrderId)).execute()
    const sub = await proposeSubstitution({ businessSlug: 'unpaid-r2', orderId: Number(unpaidOrderId), orderItemId: Number(itemId), replacementProductId: null })
    expect(sub).toMatchObject({ ok: false, status: 409 })
    const credits = await db.selectFrom('store_credits').where('order_id', '=', Number(unpaidOrderId)).selectAll().execute()
    expect(credits).toHaveLength(0)
  })

  test('approves store credit for a paid order issue and blocks credit approval on an unpaid order', async () => {
    const { marketId, businessId } = seedMarketAndBusiness(database, 'credit-decision')
    const userId = await seedUser('credit-buyer@tipami.test', 'Buyer')
    const customerId = await seedCustomer('credit-buyer@tipami.test', userId, 'Buyer')

    const [paidOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: businessId,
      market_id: marketId,
      customer_id: customerId,
      status: 'DELIVERED',
      order_type: 'DELIVERY',
      subtotal_cents: 1800,
      total_amount: 1800,
      currency: 'usd',
      tracking_token: 'credit-tok-paid',
    }])
    database.seed('payments', [{
      uuid: crypto.randomUUID(),
      order_id: paidOrderId,
      customer_id: customerId,
      amount: 1800,
      currency: 'usd',
      transaction_id: 'pi_credit_decision_1',
      payment_provider: 'stripe',
      method: 'creditCard',
      status: 'succeeded',
    }])
    const [paidIssueId] = database.seed('order_issues', [{
      uuid: crypto.randomUUID(),
      order_id: paidOrderId,
      customer_id: customerId,
      category: 'wrong_item',
      description: 'Received the wrong dish',
      requested_cents: 1800,
      approved_cents: 0,
      status: 'needs_review',
      resolution_type: 'pending',
    }])

    const approved = await decideAdminOrderIssue(Number(paidIssueId), 'approve_credit')
    expect(approved).toMatchObject({
      ok: true,
      issue: {
        status: 'credit_issued',
        resolutionType: 'credit',
        approvedCents: 1800,
      },
    })
    const credits = await db.selectFrom('store_credits').where('order_id', '=', Number(paidOrderId)).selectAll().execute() as Array<Record<string, unknown>>
    expect(credits).toHaveLength(1)
    expect(Number(credits[0]?.amount_cents)).toBe(1800)

    const [refundOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: businessId,
      market_id: marketId,
      customer_id: customerId,
      status: 'DELIVERED',
      order_type: 'DELIVERY',
      subtotal_cents: 1600,
      total_amount: 1600,
      currency: 'usd',
      tracking_token: 'refund-tok-paid',
    }])
    database.seed('payments', [{
      uuid: crypto.randomUUID(),
      order_id: refundOrderId,
      customer_id: customerId,
      amount: 1600,
      currency: 'usd',
      transaction_id: 'pi_refund_decision_1',
      payment_provider: 'stripe',
      method: 'creditCard',
      status: 'succeeded',
    }])
    const [refundIssueId] = database.seed('order_issues', [{
      uuid: crypto.randomUUID(),
      order_id: refundOrderId,
      customer_id: customerId,
      category: 'missing_item',
      description: 'Missing main course',
      requested_cents: 1600,
      approved_cents: 0,
      status: 'needs_review',
      resolution_type: 'pending',
    }])
    const approvedRefund = await decideAdminOrderIssue(Number(refundIssueId), 'approve_refund')
    expect(approvedRefund).toMatchObject({
      ok: true,
      issue: {
        status: 'refund_pending',
        resolutionType: 'refund',
        approvedCents: 1600,
      },
    })

    const [unpaidOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: businessId,
      market_id: marketId,
      customer_id: customerId,
      status: 'DELIVERED',
      order_type: 'DELIVERY',
      subtotal_cents: 1200,
      total_amount: 1200,
      currency: 'usd',
      requires_checkout_payment: 1,
      tracking_token: 'credit-tok-unpaid',
    }])
    const [unpaidIssueId] = database.seed('order_issues', [{
      uuid: crypto.randomUUID(),
      order_id: unpaidOrderId,
      customer_id: customerId,
      category: 'missing_item',
      description: 'Never paid',
      requested_cents: 1200,
      approved_cents: 0,
      status: 'needs_review',
      resolution_type: 'pending',
    }])
    expect(await decideAdminOrderIssue(Number(unpaidIssueId), 'approve_credit')).toMatchObject({ ok: false, status: 409 })

    expect(await decideAdminOrderIssue(Number(paidIssueId), 'unknown_action')).toMatchObject({ ok: false })
    expect(await decideAdminOrderIssue(999_999, 'reject')).toMatchObject({ ok: false })
    expect(await decideAdminOrderIssue(Number(paidIssueId), 'reject')).toMatchObject({ ok: false })

    const [cancelledOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: businessId,
      market_id: marketId,
      customer_id: customerId,
      status: 'CANCELLED',
      order_type: 'DELIVERY',
      subtotal_cents: 1200,
      total_amount: 1200,
      currency: 'usd',
      tracking_token: 'credit-tok-cancelled',
    }])
    const [cancelledIssueId] = database.seed('order_issues', [{
      uuid: crypto.randomUUID(),
      order_id: cancelledOrderId,
      customer_id: customerId,
      category: 'missing_item',
      description: 'Order already cancelled',
      requested_cents: 1200,
      approved_cents: 0,
      status: 'needs_review',
      resolution_type: 'pending',
    }])
    expect(await decideAdminOrderIssue(Number(cancelledIssueId), 'approve_credit')).toMatchObject({ ok: false })
  })
})
