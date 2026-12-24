import { describe, expect, spyOn, test } from 'bun:test'
import { log } from '@stacksjs/logging'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { walletCreditBalance } from '../../app/Actions/Loyalty/wallet-credit'
import { recordOrderCancellation, retryCancellationPayment } from '../../app/Actions/Order/cancel'
import { recheckOrderIssueRefund, reconcileOrderIssueRefund } from '../../app/Actions/Order/issue-refund'
import type { IssueRefundProvider } from '../../app/Actions/Order/issue-refund'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { decideAdminOrderIssue, listOrderIssues, openAdminOrderIssues, reportOrderIssue } from '../../app/Actions/Order/issues'
import { buyerKitchenThread, merchantKitchenThread, sendBuyerKitchenMessage, sendMerchantKitchenMessage } from '../../app/Actions/Order/merchant-messages'
import { buildReorderCart, recentReorderShortcuts } from '../../app/Actions/Order/reorder'
import { platformFeePercent, priceOrder } from '../../app/Actions/Order/pricing'
import { orderSubstitutionsFor, proposeSubstitution, respondToSubstitution } from '../../app/Actions/Order/substitutions'
import { prepareNativePaymentSheet } from '../../app/Actions/Payment/native-wallet'
import { paymentInstrumentFingerprint } from '../../app/Actions/Payment/checkout'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { assertDatabaseHas, assertDatabaseMissing, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

function seedCardPayment(orderId: number, customerId: number, amount: number, fingerprint: string | null = null) {
  database.seed('payments', [{
    uuid: crypto.randomUUID(), order_id: orderId, customer_id: customerId, amount, currency: 'usd',
    transaction_id: `pi_seed${crypto.randomUUID().replace(/-/g, '')}`, payment_provider: 'stripe', method: 'creditCard',
    status: 'succeeded', payment_fingerprint: fingerprint,
  }])
}

async function seedBuyerOrder(opts: {
  status?: string
  orderType?: 'DELIVERY' | 'PICKUP' | 'DINE_IN'
  /** A dine-in round's table tab, as the bill left it. */
  tab?: { status: 'open' | 'awaiting_payment' | 'closed', paidCents: number }
  subtotalCents?: number
  taxCents?: number
  deliveryFee?: number
  serviceFee?: number
  tipAmount?: number
  secondItemQuantity?: number
  discountCents?: number
  taxInclusive?: boolean
} = {}) {
  const visitorToken = `visitor${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
  const [marketId] = database.seed('markets', [factory.market({ slug: `sm-${Math.random().toString(36).slice(2, 6)}` })])
  const customerId = await customerForVisitor(visitorToken, 'Test Diner')
  if (!customerId)
    throw new Error('Failed to create test customer')
  const slug = `cafe-${Math.random().toString(36).slice(2, 8)}`
  const [businessId] = database.seed('businesses', [factory.business({
    slug,
    name: 'Neighborhood Kitchen',
    is_partner: 1,
    offers_delivery: 1,
    market_id: marketId,
  })])
  const [categoryId] = database.seed('categories', [{
    uuid: crypto.randomUUID(),
    business_id: businessId,
    name: 'Mains',
    slug: `mains-${Math.random().toString(36).slice(2, 6)}`,
    display_order: 1,
  }])
  const [prodA, prodB, prodOut] = database.seed('products', [
    factory.product({
      business_id: businessId,
      category_id: categoryId,
      name: 'Spicy Ramen',
      price: 1600,
      is_available: 1,
    }),
    factory.product({
      business_id: businessId,
      category_id: categoryId,
      name: 'Miso Soup',
      price: 1100,
      is_available: 1,
    }),
    factory.product({
      business_id: businessId,
      category_id: categoryId,
      name: 'Sold Out Special',
      price: 1400,
      is_available: 0,
    }),
  ])

  const subtotal = opts.subtotalCents ?? 3000
  const tax = opts.taxCents ?? 270
  const deliveryFee = opts.deliveryFee ?? 400
  const serviceFee = opts.serviceFee ?? 100
  const tipAmount = opts.tipAmount ?? 300
  const discount = opts.discountCents ?? 0
  const total = subtotal - discount + (opts.taxInclusive ? 0 : tax) + deliveryFee + serviceFee + tipAmount
  const trackingToken = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
  const orderUuid = crypto.randomUUID()
  let tableId: number | null = null
  let tabId: number | null = null
  if (opts.tab) {
    [tableId] = database.seed('tables', [{ uuid: crypto.randomUUID(), label: 'T1', qr_token: crypto.randomUUID(), business_id: businessId }]) as [number]
    ;[tabId] = database.seed('tabs', [{ uuid: crypto.randomUUID(), business_id: businessId, table_id: tableId,
      status: opts.tab.status, total_cents: total, paid_cents: opts.tab.paidCents }]) as [number]
  }

  const [orderId] = database.seed('orders', [{
    uuid: orderUuid,
    business_id: businessId,
    customer_id: customerId,
    status: opts.status ?? 'DELIVERED',
    order_type: opts.orderType ?? 'DELIVERY',
    subtotal_cents: subtotal,
    tax_amount: tax,
    delivery_fee: deliveryFee,
    service_fee_cents: serviceFee,
    tip_amount: tipAmount,
    total_amount: total,
    discount_amount: discount,
    currency: 'usd',
    tracking_token: trackingToken,
    delivery_address: opts.deliveryAddress ?? `${Math.floor(Math.random() * 90_000) + 100} Ocean Ave`,
    table_id: tableId,
    tab_id: tabId,
  }])
  if (opts.paid ?? true)
    seedCardPayment(orderId!, customerId, total)
  if (opts.established ?? true) {
    const [earlier] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED', order_type: 'PICKUP',
      subtotal_cents: 1000, tax_amount: 0, delivery_fee: 0, service_fee_cents: 0, tip_amount: 0, total_amount: 1000,
      currency: 'usd', tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24), delivery_address: '',
      created_at: '2026-01-05 18:00:00',
    }])
    seedCardPayment(earlier!, customerId, 1000)
  }

  const [itemA, itemOut] = database.seed('order_items', [
    {
      order_id: orderId,
      product_id: prodA,
      product_name: 'Spicy Ramen',
      price: 1600,
      quantity: 1,
      special_instructions: 'Extra scallions',
    },
    {
      order_id: orderId,
      product_id: prodOut,
      product_name: 'Sold Out Special',
      price: 1400,
      quantity: opts.secondItemQuantity ?? 1,
      special_instructions: '',
    },
  ])

  return {
    visitorToken,
    buyer: { visitorToken, userId: null },
    customerId: customerId!,
    businessId: businessId!,
    slug,
    orderId: orderId!,
    orderUuid,
    trackingToken,
    prodA: prodA!,
    prodB: prodB!,
    itemA: itemA!,
    itemOut: itemOut!,
    tabId,
  }
}

describe('one-tap reorder', () => {
  test.each(['DELIVERY', 'PICKUP', 'DINE_IN'] as const)('rebuilding %s carries over only a repeatable handoff', async (orderType) => {
    const seeded = await seedBuyerOrder({ orderType })
    const result = await buildReorderCart(seeded.orderId, seeded.buyer)
    expect(result.ok).toBe(true)
    if (result.ok)
      expect(result.fulfilment).toBe(orderType === 'DINE_IN' ? undefined : orderType.toLowerCase())
  })

  test('repeated extras use current menu names and prices for every portion', async () => {
    const seeded = await seedBuyerOrder()
    const [group] = database.seed('modifier_groups', [{ name: 'Extras', min_selections: 0, max_selections: 2, allows_quantity: 1, product_id: seeded.prodA }])
    const [option] = database.seed('modifiers', [{ name: 'Roasted tofu', price_delta_cents: 175, is_available: 1, modifier_group_id: group }])
    database.seed('order_item_modifiers', [{
      uuid: crypto.randomUUID(), order_item_id: seeded.itemA, modifier_id: option,
      group_name: 'Toppings', name: 'Tofu', price_delta_cents: 100, quantity: 2,
    }])
    database.connection().query('UPDATE order_items SET quantity = 3 WHERE id = ?').run(seeded.itemA)
    expect(await buildReorderCart(seeded.orderId, seeded.buyer)).toMatchObject({
      ok: true, estimatedSubtotalCents: 5850,
      lines: [{ unitPriceCents: 1950, quantity: 3, modifierIds: [option, option], modifierNames: ['Roasted tofu', 'Roasted tofu'] }],
    })
    database.connection().query('UPDATE modifier_groups SET allows_quantity = 0 WHERE id = ?').run(group!)
    expect(await buildReorderCart(seeded.orderId, seeded.buyer)).toMatchObject({ ok: false, status: 409 })
  })

  test.each([0, 51])('invalid stored option quantity %i blocks reordering the dish', async (quantity) => {
    const seeded = await seedBuyerOrder()
    const [group] = database.seed('modifier_groups', [{ name: 'Extras', min_selections: 0, max_selections: 1, product_id: seeded.prodA }])
    const [option] = database.seed('modifiers', [{ name: 'Tofu', price_delta_cents: 175, is_available: 1, modifier_group_id: group }])
    database.seed('order_item_modifiers', [{
      uuid: crypto.randomUUID(), order_item_id: seeded.itemA, modifier_id: option,
      group_name: 'Extras', name: 'Tofu', price_delta_cents: 100, quantity,
    }])
    expect(await buildReorderCart(seeded.orderId, seeded.buyer)).toMatchObject({ ok: false, status: 409 })
  })

  test('changed options omit the affected dish rather than ordering it plain', async () => {
    const seeded = await seedBuyerOrder()
    const [group] = database.seed('modifier_groups', [{ name: 'Extras', min_selections: 0, max_selections: 1, product_id: seeded.prodA }])
    const [option] = database.seed('modifiers', [{ name: 'Tofu', price_delta_cents: 175, is_available: 0, modifier_group_id: group }])
    database.seed('order_item_modifiers', [{
      uuid: crypto.randomUUID(), order_item_id: seeded.itemA, modifier_id: option,
      group_name: 'Extras', name: 'Tofu', price_delta_cents: 100, quantity: 1,
    }])
    database.seed('order_items', [{ order_id: seeded.orderId, product_id: seeded.prodB, product_name: 'Miso Soup', price: 1100, quantity: 1 }])
    const result = await buildReorderCart(seeded.orderId, seeded.buyer)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.lines.map(line => line.name)).toEqual(['Miso Soup'])
      expect(result.unavailableItems.map(item => item.name)).toEqual(['Spicy Ramen', 'Sold Out Special'])
      expect(result.estimatedSubtotalCents).toBe(1100)
    }
  })

  test('reconstructs available lines and flags unavailable items cleanly', async () => {
    const seeded = await seedBuyerOrder()
    const result = await buildReorderCart(seeded.orderId, seeded.buyer)

    expect(result.ok).toBe(true)
    if (!result.ok)
      return

    expect(result.businessSlug).toBe(seeded.slug)
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.name).toBe('Spicy Ramen')
    expect(result.lines[0]?.notes).toBe('Extra scallions')
    expect(result.unavailableItems).toHaveLength(1)
    expect(result.unavailableItems[0]?.name).toBe('Sold Out Special')
    expect(result.estimatedSubtotalCents).toBe(1600)
  })

  test('lists recent delivered orders for quick reorder shortcuts', async () => {
    const seeded = await seedBuyerOrder({ status: 'DELIVERED', established: false })
    const shortcuts = await recentReorderShortcuts(seeded.buyer)

    expect(shortcuts).toHaveLength(1)
    expect(shortcuts[0]?.orderId).toBe(seeded.orderId)
    expect(shortcuts[0]?.itemSummary).toContain('Spicy Ramen')
  })

  test('blocks another buyer from reordering an order they do not own', async () => {
    const seeded = await seedBuyerOrder()
    const res = await buildReorderCart(seeded.orderId, { visitorToken: 'someone-else', userId: null })
    expect(res.ok).toBe(false)
    if (!res.ok)
      expect(res.status).toBe(403)
  })
})

describe('self-serve partial refunds and issue resolution', () => {
  const refundAmount = 1737

  async function reportPaidIssue(walletCents = 0) {
    const order = await seedBuyerOrder({ status: 'SHIPPED', subtotalCents: 3000, taxCents: 300, paid: false })
    if (walletCents) {
      await db.updateTable('orders').set({ checkout_wallet_cents: walletCents }).where('id', '=', order.orderId).execute()
      const scoped = Math.min(400, walletCents)
      const grants = [scoped, walletCents - scoped].filter(amount => amount > 0)
      for (const [index, amount] of grants.entries()) {
        const [grantId] = database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: order.customerId,
          business_id: index === 0 ? order.businessId : null, currency: 'usd', amount_cents: amount }])
        database.seed('order_wallet_allocations', [{ order_id: order.orderId, store_credit_id: grantId, amount_cents: amount,
          captured_at: Math.floor(Date.now() / 1000) }])
      }
    }
    const intent: Awaited<ReturnType<IssueRefundProvider['intent']>> = {
      id: 'pi_orderSupport', amount: 4100 - walletCents, amount_received: 4100 - walletCents, currency: 'usd', livemode: false,
      status: 'succeeded', metadata: { orderId: String(order.orderId), orderUuid: order.orderUuid },
      transfer_data: null, latest_charge: null, application_fee_amount: null,
    }
    if (intent.amount > 0) database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: order.orderId, amount: intent.amount, transaction_id: intent.id,
      currency: 'USD', payment_provider: 'stripe', method: 'creditCard', status: 'succeeded',
    }])
    const result = await reportOrderIssue(order.trackingToken, order.buyer, {
      category: 'missing_item', affectedItems: [{ orderItemId: order.itemA, quantity: 1 }],
    })
    expect(result).toMatchObject({
      ok: true,
      issue: { faultParty: 'merchant', resolutionType: 'refund', status: 'refund_pending',
        refundConfirmed: false, approvedCents: refundAmount, taxRefundCents: 137 },
    })
    assertDatabaseHas('jobs', { queue: 'delivery-refunds' })
    assertDatabaseMissing('ledger_entries', { order_id: order.orderId, kind: 'refund' })
    if (!result.ok)
      throw new Error('The report did not enter the refund queue')

    return { ...order, intent, issue: result.issue }
  }

  test.each([3000, 4100])('restores support refunds to the original grants with %d cents of captured wallet credit', async (walletCents) => {
    const { orderId, trackingToken, buyer, businessId, customerId, itemOut, issue, intent } = await reportPaidIssue(walletCents)
    const restored = refundAmount - intent.amount
    expect(await walletCreditBalance([customerId], 'usd', businessId)).toBe(0)
    let writes = 0
    let providerLoads = 0
    let reply: Awaited<ReturnType<IssueRefundProvider['create']>> | undefined
    const requestedAt = Date.now()
    const load = async (): Promise<IssueRefundProvider> => {
      providerLoads++
      return {
        intent: async () => intent,
        refunds: async () => reply ? [reply] : [],
        create: async (id, amount, reference) => {
          expect([id, amount, reference]).toEqual([intent.id, intent.amount, issue.uuid])
          writes++
          reply = { id: 're_mixedsupport', amount, currency: intent.currency, payment_intent: id, status: 'pending',
            metadata: { tipamiOrderIssue: reference } }
          return reply
        },
      }
    }
    await reconcileOrderIssueRefund(issue.id, requestedAt, 0, false, load)
    if (reply) {
      expect(await walletCreditBalance([customerId], 'usd', businessId)).toBe(0)
      reply.status = 'succeeded'
      await Promise.all([1, 1].map(attempt => reconcileOrderIssueRefund(issue.id, requestedAt, attempt, false, load)))
    }
    expect(writes).toBe(intent.amount ? 1 : 0)
    if (!intent.amount) expect(providerLoads).toBe(0)
    expect(await listOrderIssues(trackingToken, buyer)).toMatchObject({ ok: true,
      issues: [{ id: issue.id, refundConfirmed: true, walletRestoredCents: restored }] })
    expect(await walletCreditBalance([customerId], 'usd', businessId)).toBe(restored)
    expect(await walletCreditBalance([customerId], 'usd', null)).toBe(restored - 400)
    const restores = database.connection().query(`
      SELECT credit.business_id, restoration.amount_cents
      FROM order_wallet_restorations AS restoration
      JOIN order_wallet_allocations AS allocation ON allocation.id = restoration.order_wallet_allocation_id
      JOIN store_credits AS credit ON credit.id = allocation.store_credit_id
      WHERE restoration.order_issue_id = ? ORDER BY allocation.id
    `).all(issue.id)
    expect(restores).toEqual([{ business_id: businessId, amount_cents: 400 }, { business_id: null, amount_cents: restored - 400 }])

    if (intent.amount) {
      const next = await reportOrderIssue(trackingToken, buyer, { category: 'missing_item', affectedItems: [{ orderItemId: itemOut, quantity: 1 }] })
      if (!next.ok)
        throw new Error(next.reason)
      const approved = next.issue.status === 'needs_review' ? await decideAdminOrderIssue(next.issue.id, 'approve_refund') : next
      if (!approved.ok)
        throw new Error('The second refund could not be approved')
      await reconcileOrderIssueRefund(next.issue.id, requestedAt, 0, false, load)
      expect(writes).toBe(1)
      expect(await walletCreditBalance([customerId], 'usd', businessId)).toBe(restored + approved.issue.approvedCents)
      assertDatabaseHas('order_issues', { id: next.issue.id, status: 'refunded', stripe_refund_id: null })
    }

    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
    if (intent.amount) {
      const provider = await load()
      await reconcileOrderCancellation(cancellation.id, 0, async () => ({
        intent: provider.intent, refunds: provider.refunds,
        cancel: async () => { throw new Error('A captured payment cannot be cancelled') },
        refund: async () => { throw new Error('The card was already refunded completely') },
      }))
      assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    }
    expect(await walletCreditBalance([customerId], 'usd', businessId)).toBe(walletCents)
    expect(database.connection().query('SELECT SUM(amount_cents) AS cents FROM ledger_entries WHERE order_id = ?').get(orderId))
      .toEqual({ cents: 0 })
  })

  test.each([0, 1000])('reads back a lost Stripe reply once with %d cents of wallet credit', async (walletCents) => {
    const seeded = await reportPaidIssue(walletCents)
    const { issue, intent } = seeded
    const refund: Awaited<ReturnType<IssueRefundProvider['create']>> = {
      id: 're_support', amount: refundAmount, currency: 'usd', payment_intent: intent.id,
      status: 'pending', metadata: { tipamiOrderIssue: issue.uuid },
    }
    let creates = 0
    const provider: IssueRefundProvider = {
      intent: async () => intent,
      refunds: async () => creates ? [refund] : [],
      create: async (id, amount, reference) => {
        expect([id, amount, reference]).toEqual([intent.id, refundAmount, issue.uuid])
        creates++
        throw new Error('Stripe processed it, but its reply was lost')
      },
    }
    const requestedAt = Date.now()
    await reconcileOrderIssueRefund(issue.id, requestedAt, 0, false, async () => provider)
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_processing', stripe_refund_id: null })
    await reconcileOrderIssueRefund(issue.id, requestedAt, 1, false, async () => provider)
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_processing', stripe_refund_id: refund.id })
    assertDatabaseMissing('ledger_entries', { order_id: seeded.orderId, kind: 'refund' })

    refund.status = 'succeeded'
    await Promise.all([
      reconcileOrderIssueRefund(issue.id, requestedAt, 2, false, async () => provider),
      reconcileOrderIssueRefund(issue.id, requestedAt, 2, false, async () => provider),
    ])
    expect(creates).toBe(1)
    expect(await listOrderIssues(seeded.trackingToken, seeded.buyer)).toMatchObject({
      ok: true, issues: [{ id: issue.id, status: 'refunded', refundConfirmed: true }],
    })
    const amounts = database.connection().query('SELECT party_type, amount_cents FROM ledger_entries WHERE order_id = ? ORDER BY id').all(seeded.orderId)
    expect(amounts).toEqual([{ party_type: 'business', amount_cents: -1600 }, { party_type: 'tax', amount_cents: -137 }])

    const cancellation = await db.transaction(() => recordOrderCancellation(seeded.orderId, null), sqliteWriteOptions())
    await reconcileOrderCancellation(cancellation.id, 0, async () => ({
      intent: provider.intent,
      refunds: provider.refunds,
      cancel: async () => { throw new Error('An already captured intent cannot be cancelled') },
      refund: async (_intent, amount) => {
        expect(amount).toBe(intent.amount - refundAmount)
        return { ...refund, id: 're_cancellation', amount }
      },
    }))
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    assertDatabaseHas('payments', { order_id: seeded.orderId, refund_amount: intent.amount })
    const net = database.connection().query('SELECT SUM(amount_cents) AS total FROM ledger_entries WHERE order_id = ?').get(seeded.orderId)
    expect(net).toEqual({ total: 0 })
  })

  test('verifies a partial EUR destination refund against its linked USD reversal and the application fee', async () => {
    const { issue, intent, orderId, businessId } = await reportPaidIssue()
    database.connection().query("UPDATE orders SET currency = 'EUR' WHERE id = ?").run(orderId)
    database.connection().query("UPDATE payments SET currency = 'EUR' WHERE order_id = ?").run(orderId)
    const [accountId] = database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(), business_id: businessId, country: 'DE', stripe_account_id: 'acct_supportTest',
    }])
    const planUuid = crypto.randomUUID()
    database.seed('order_connect_payments', [{
      uuid: planUuid, order_id: orderId, business_connect_account_id: accountId, stripe_account_id: 'acct_supportTest',
      currency: 'eur', total_cents: intent.amount, merchant_cents: 4000, platform_cents: 100, courier_cents: 0, tax_cents: 0,
      stripe_charge_id: 'ch_support', stripe_transfer_id: 'tr_support', stripe_fee_id: 'fee_support',
    }])
    intent.currency = 'eur'
    intent.latest_charge = 'ch_support'
    intent.transfer_data = { destination: 'acct_supportTest' }
    intent.application_fee_amount = 100
    intent.metadata.tipamiConnectOrder = planUuid

    database.seed('ledger_entries', [
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId,
        kind: 'order_revenue', amount_cents: 4000, currency: 'eur' },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId,
        kind: 'payout', amount_cents: -4000, currency: 'eur', external_reference: 'tr_support' },
    ])
    const refund: Awaited<ReturnType<IssueRefundProvider['create']>> = {
      id: 're_connectSupport', amount: refundAmount, currency: 'eur', payment_intent: intent.id, charge: 'ch_support',
      status: 'succeeded', metadata: { tipamiOrderIssue: issue.uuid }, transfer_reversal: 'trr_support',
    }
    let creates = 0
    let appliedFee = 0
    let fullyRefunded = false
    let roundingReversed = false
    let sourceRefund = 're_unrelated'
    const provider: IssueRefundProvider = {
      intent: async () => intent,
      refunds: async () => creates ? [refund] : [],
      create: async (_paymentId, amount, _reference, source) => {
        expect(amount).toBe(refundAmount)
        expect(source.transfer_data?.destination).toBe('acct_supportTest')
        creates++
        return refund
      },
      connect: {
        funds: async () => ({
          charge: {
            id: 'ch_support', livemode: false, payment_intent: intent.id, paid: true, captured: true,
            currency: 'eur', amount: 4100, amount_captured: 4100, amount_refunded: fullyRefunded ? 4100 : creates ? refundAmount : 0,
            balance_transaction: { amount: 4500, currency: 'usd', exchange_rate: 4500 / 4100, source: 'ch_support' },
            transfer_data: { destination: 'acct_supportTest' }, transfer: 'tr_support',
            application_fee: 'fee_support', application_fee_amount: 100,
          },
          transfer: {
            id: 'tr_support', livemode: false, destination: 'acct_supportTest', source_transaction: 'ch_support',
            currency: 'usd', amount: 4500, amount_reversed: fullyRefunded ? (roundingReversed ? 4500 : 4499) : creates ? 1906 : 0,
            reversed: roundingReversed,
          },
          fee: {
            id: 'fee_support', livemode: false, account: 'acct_supportTest', currency: 'eur', amount: 100,
            amount_refunded: fullyRefunded ? 100 : appliedFee, originating_transaction: 'ch_support', charge: 'ch_support', refunded: fullyRefunded,
          },
        }),
        reversal: async () => ({
          id: 'trr_support', amount: 1906, currency: 'usd', transfer: 'tr_support', source_refund: sourceRefund,
        }),
      },
    }
    const requestedAt = Date.now()
    await reconcileOrderIssueRefund(issue.id, requestedAt, 0, false, async () => provider)
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_processing', stripe_refund_id: refund.id })
    assertDatabaseMissing('ledger_entries', { order_id: orderId, kind: 'refund' })
    appliedFee = 42
    await reconcileOrderIssueRefund(issue.id, requestedAt, 1, false, async () => provider)
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_uncertain' })
    assertDatabaseMissing('ledger_entries', { order_id: orderId, kind: 'refund' })

    sourceRefund = refund.id
    expect(await recheckOrderIssueRefund(issue.id)).toBe(true)
    await reconcileOrderIssueRefund(issue.id, requestedAt, 0, true, async () => provider)
    expect(creates).toBe(1)
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refunded', stripe_refund_id: refund.id })
    assertDatabaseHas('ledger_entries', { order_id: orderId, party_type: 'business', kind: 'payout',
      currency: 'eur', amount_cents: refundAmount - appliedFee, external_reference: `support-connect-refund:${issue.uuid}:trr_support` })
    assertDatabaseHas('ledger_entries', { order_id: orderId, party_type: 'tax', kind: 'refund', amount_cents: -137 })
    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
    const cancellationRow = await db.selectFrom('delivery_cancellations').where('id', '=', cancellation.id)
      .select('uuid').executeTakeFirstOrThrow()
    await reconcileOrderCancellation(cancellation.id, 0, async () => ({
      intent: provider.intent,
      refunds: provider.refunds,
      connectFunds: provider.connect?.funds,
      cancel: async () => { throw new Error('The destination payment already settled') },
      connectRounding: {
        read: async (transferId, reversalId) => reversalId === 'trr_rest'
          ? { id: reversalId, amount: 2593, currency: 'usd', transfer: transferId, source_refund: 're_connectRest' }
          : await provider.connect!.reversal(transferId, reversalId),
        reverse: async (transferId, amount, cancellationId) => {
          expect(transferId).toBe('tr_support')
          expect(amount).toBe(1)
          expect(cancellationId).toBe(cancellationRow.uuid!)
          expect(roundingReversed).toBe(false)
          roundingReversed = true
        },
      },
      refund: async (_intent, amount, cancellationId) => {
        expect(amount).toBe(intent.amount - refundAmount)
        fullyRefunded = true
        return { ...refund, id: 're_connectRest', amount, metadata: { tipamiCancellationId: cancellationId }, transfer_reversal: 'trr_rest' }
      },
    }))
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, party_type: 'business', kind: 'payout',
      currency: 'eur', amount_cents: 4000 - refundAmount + appliedFee, external_reference: 'tr_support' })
    const net = database.connection().query('SELECT SUM(amount_cents) AS cents FROM ledger_entries WHERE order_id = ?').get(orderId)
    expect(net).toEqual({ cents: 0 })
  })

  test('caps competing damage claims and refunds the remaining delivery balance on cancellation', async () => {
    const { orderId, trackingToken, buyer, issue, intent, itemOut } = await reportPaidIssue()
    const damage = { category: 'damaged_in_transit' as const, affectedItems: [{ orderItemId: itemOut, quantity: 1 }] }
    const reports = await Promise.all([
      reportOrderIssue(trackingToken, buyer, damage),
      reportOrderIssue(trackingToken, buyer, damage),
    ])
    const accepted = reports.find(report => report.ok)
    expect(reports.filter(report => report.ok)).toHaveLength(1)
    expect(reports.find(report => !report.ok)).toMatchObject({ status: 409 })
    if (!accepted?.ok)
      throw new Error('One damage report should reserve the remaining item and delivery fee')

    const damageIssue = accepted.issue
    // The first report covers $16.00 of food and $1.37 of tax. The
    // second covers $14.00 of food, $4.00 of delivery, and $1.54 of tax.
    expect(damageIssue).toMatchObject({ status: 'refund_pending', approvedCents: 1954, feeRefundCents: 400, taxRefundCents: 154 })
    const refunds: Awaited<ReturnType<IssueRefundProvider['refunds']>> = []
    const provider: IssueRefundProvider = {
      intent: async () => intent,
      refunds: async () => [...refunds],
      create: async (paymentId, amount, reference) => {
        expect(paymentId).toBe(intent.id)
        expect(refunds.some(refund => refund.metadata?.tipamiOrderIssue === reference)).toBe(false)
        const refund = {
          id: `re_claim${refunds.length + 1}`, amount, currency: 'usd', payment_intent: paymentId,
          status: 'succeeded', metadata: { tipamiOrderIssue: reference },
        }
        refunds.push(refund)
        return refund
      },
    }
    const requestedAt = Date.now()
    await Promise.all([issue.id, damageIssue.id].map(id =>
      reconcileOrderIssueRefund(id, requestedAt, 0, false, async () => provider),
    ))
    await reconcileOrderIssueRefund(damageIssue.id, requestedAt, 1, false, async () => provider)
    expect(refunds.map(refund => refund.amount).sort((a, b) => a - b)).toEqual([1737, 1954])
    expect(await listOrderIssues(trackingToken, buyer)).toMatchObject({ ok: true, issues: [
      { id: damageIssue.id, refundConfirmed: true }, { id: issue.id, refundConfirmed: true },
    ] })
    const ledger = database.connection().query(`
      SELECT party_type, SUM(amount_cents) AS cents FROM ledger_entries
      WHERE order_id = ? AND kind = 'refund' GROUP BY party_type ORDER BY party_type
    `)
    expect(ledger.all(orderId)).toEqual([
      { party_type: 'business', cents: -1600 },
      { party_type: 'platform', cents: -1800 },
      { party_type: 'tax', cents: -291 },
    ])

    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
    await reconcileOrderCancellation(cancellation.id, 0, async () => ({
      intent: provider.intent,
      refunds: provider.refunds,
      cancel: async () => { throw new Error('The original card payment was captured') },
      refund: async (payment, amount, reference) => {
        // Only the service fee, tip and remaining tax are still refundable.
        expect([payment.id, amount]).toEqual([intent.id, 409])
        const refund = { ...refunds[0]!, id: 're_remaining', amount, metadata: { tipamiCancellationId: reference } }
        refunds.push(refund)
        return refund
      },
    }))
    expect(refunds.reduce((total, refund) => total + refund.amount, 0)).toBe(4100)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    assertDatabaseHas('payments', { order_id: orderId, refund_amount: 4100 })
    expect(ledger.all(orderId)).toEqual([
      { party_type: 'business', cents: 0 }, { party_type: 'platform', cents: 0 }, { party_type: 'tax', cents: 0 },
    ])
  })

  test('reviews a duplicate provider refund before releasing the verified cancellation remainder', async () => {
    const { issue, intent, orderId } = await reportPaidIssue()
    const partial = {
      id: 're_first', amount: refundAmount, currency: 'usd', payment_intent: intent.id,
      status: 'succeeded', metadata: { tipamiOrderIssue: issue.uuid },
    }
    await reconcileOrderIssueRefund(issue.id, Date.now(), 0, false, async () => ({
      intent: async () => intent, refunds: async () => [], create: async () => partial,
    }))
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refunded', stripe_refund_id: partial.id })
    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
    const requestedAmounts: number[] = []
    const run = (refunds: [typeof partial] | [typeof partial, typeof partial]) => reconcileOrderCancellation(cancellation.id, 0, async () => ({
      intent: async () => intent,
      refunds: async () => refunds,
      cancel: async () => { throw new Error('The original card payment was captured') },
      refund: async (_payment, amount, reference) => {
        requestedAmounts.push(amount)
        return { ...partial, id: 're_remaining', amount, metadata: { tipamiCancellationId: reference } }
      },
    }))

    await run([partial, { ...partial }])
    expect(requestedAmounts).toEqual([])
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'review' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'succeeded' })

    expect(await retryCancellationPayment(cancellation.id)).toBe(true)
    await run([partial])
    expect(requestedAmounts).toEqual([2363])
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'refunded', refund_amount: 4100 })
  })

  test('lets full cancellation take over a support refund that has not been sent', async () => {
    const seeded = await reportPaidIssue()
    await db.transaction(() => recordOrderCancellation(seeded.orderId, null), sqliteWriteOptions())
    let providerLoaded = false
    await reconcileOrderIssueRefund(seeded.issue.id, Date.now(), 0, false, async () => {
      providerLoaded = true
      throw new Error('A superseded request should not load Stripe')
    })
    expect(providerLoaded).toBe(false)
    assertDatabaseHas('order_issues', { id: seeded.issue.id, status: 'refund_superseded' })
    assertDatabaseMissing('ledger_entries', { order_id: seeded.orderId, kind: 'refund' })
    expect(await openAdminOrderIssues(true, seeded.orderId)).toMatchObject([{
      id: seeded.issue.id, status: 'refund_superseded', recentResolution: true, refundConfirmed: false,
    }])
  })

  test('waits for a support refund already processing before issuing the rest of a cancellation', async () => {
    const { issue, intent, orderId } = await reportPaidIssue()
    const partial: Awaited<ReturnType<IssueRefundProvider['create']>> = {
      id: 're_pending', amount: refundAmount, currency: 'usd', payment_intent: intent.id,
      status: 'pending', metadata: { tipamiOrderIssue: issue.uuid },
    }
    const requestedAt = Date.now()
    await reconcileOrderIssueRefund(issue.id, requestedAt, 0, false, async () => ({
      intent: async () => intent, refunds: async () => [], create: async () => partial,
    }))
    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
    let loaded = false
    await reconcileOrderCancellation(cancellation.id, 0, async () => { loaded = true; return null })
    expect(loaded).toBe(false)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'pending' })

    partial.status = 'succeeded'
    await reconcileOrderIssueRefund(issue.id, requestedAt, 1, false, async () => ({
      intent: async () => intent, refunds: async () => [partial],
      create: async () => { throw new Error('The initial refund already exists') },
    }))
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refunded' })
    assertDatabaseMissing('ledger_entries', { order_id: orderId, kind: 'refund' })
    await reconcileOrderCancellation(cancellation.id, 1, async () => ({
      intent: async () => intent, refunds: async () => [partial],
      cancel: async () => { throw new Error('The initial payment succeeded') },
      refund: async (_intent, amount) => {
        expect(amount).toBe(intent.amount - refundAmount)
        return { ...partial, id: 're_full', amount }
      },
    }))
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
  })

  test('records a failed Stripe refund without debiting the ledger', async () => {
    const { issue, intent, orderId } = await reportPaidIssue()
    const refund: Awaited<ReturnType<IssueRefundProvider['create']>> = {
      id: 're_failed', amount: refundAmount, currency: 'usd', payment_intent: intent.id,
      status: 'failed', failure_reason: 'expired_or_canceled_card', metadata: { tipamiOrderIssue: issue.uuid },
    }
    await reconcileOrderIssueRefund(issue.id, Date.now(), 0, false, async () => ({
      intent: async () => intent, refunds: async () => [], create: async () => refund,
    }))
    assertDatabaseHas('order_issues', {
      id: issue.id, stripe_refund_id: refund.id, status: 'refund_failed', review_reason: 'provider_refused', review_detail: 'refund_failed: expired_or_canceled_card',
    })
    expect((await openAdminOrderIssues()).find(row => row.id === issue.id)).toMatchObject({
      reviewReason: 'provider_refused', reviewDetail: 'refund_failed: expired_or_canceled_card',
    })
    assertDatabaseMissing('ledger_entries', { order_id: orderId, kind: 'refund' })
  })

  test('a support refund Stripe refuses outright goes to review with Stripe\'s words, and a recheck clears them', async () => {
    const { issue, intent } = await reportPaidIssue()
    const provider: IssueRefundProvider = {
      intent: async () => intent,
      refunds: async () => [],
      create: async () => {
        throw Object.assign(new Error('Refund amount exceeds the charge.'), { type: 'StripeInvalidRequestError', statusCode: 400, code: 'amount_too_large' })
      },
    }
    const error = spyOn(log, 'error').mockImplementation(async () => {})
    try {
      await reconcileOrderIssueRefund(issue.id, Date.now(), 0, false, async () => provider)
    }
    finally {
      error.mockRestore()
    }
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_review', review_reason: 'provider_refused' })
    expect((await openAdminOrderIssues()).find(row => row.id === issue.id)).toMatchObject({
      reviewReason: 'provider_refused', reviewDetail: 'amount_too_large: Refund amount exceeds the charge.',
    })
    expect(await recheckOrderIssueRefund(issue.id)).toBe(true)
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_processing', review_reason: null, review_detail: null })
  })

  test('a recheck pays a refund Stripe refused or was never asked for, and never repeats one it was', async () => {
    const { issue, intent } = await reportPaidIssue()
    const attempts: string[] = []
    let answer: () => Promise<Awaited<ReturnType<IssueRefundProvider['create']>>> = async () => {
      throw Object.assign(new Error('Try later.'), { type: 'StripeInvalidRequestError', statusCode: 400, code: 'refund_disputed_payment' })
    }
    const provider: IssueRefundProvider = {
      intent: async () => intent,
      refunds: async () => [],
      create: async (_payment, _amount, _reference, _intent, attempt) => {
        attempts.push(attempt)
        return await answer()
      },
    }
    const run = async (readOnly: boolean) => await reconcileOrderIssueRefund(issue.id, Date.now(), 0, readOnly, async () => provider)
    const silent = [spyOn(log, 'error').mockImplementation(async () => {}), spyOn(log, 'warn').mockImplementation(async () => {})]
    try {
      await run(false)
      assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_review', refund_attempt: null })

      // Asked again, under a new key. This time the reply is lost.
      answer = async () => { throw new Error('socket hang up') }
      expect(await recheckOrderIssueRefund(issue.id)).toBe(true)
      await run(true)
      expect(new Set(attempts).size).toBe(2)
      assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_processing', refund_attempt: attempts[1]! })

      // It may exist, so a recheck only looks.
      await run(true)
      expect(attempts).toHaveLength(2)
      assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_uncertain' })
    }
    finally {
      silent.forEach(spy => spy.mockRestore())
    }
  })

  test('two workers on one claim ask Stripe under one key, so it pays once', async () => {
    const { issue, intent } = await reportPaidIssue()
    const attempts: string[] = []
    // Neither goes on before both have read the claim as not yet asked for.
    const both = Promise.withResolvers<void>()
    let reading = 0
    const provider: IssueRefundProvider = {
      intent: async () => {
        if (++reading === 2)
          both.resolve()
        await both.promise
        return intent
      },
      refunds: async () => [],
      create: async (_payment, amount, _reference, _intent, attempt) => {
        attempts.push(attempt)
        return { id: 're_once', amount, currency: intent.currency, payment_intent: intent.id, charge: 'ch_support', status: 'pending', metadata: { tipamiOrderIssue: issue.uuid }, transfer_reversal: null }
      },
    }
    const work = () => reconcileOrderIssueRefund(issue.id, Date.now(), 0, false, async () => provider)
    await Promise.allSettled([work(), work()])
    expect(attempts).toHaveLength(2)
    expect(new Set(attempts).size).toBe(1)
  })

  test('the support queue says why a claim waits for a person', async () => {
    const seeded = await seedBuyerOrder({ established: false })
    const result = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item', affectedItems: [{ orderItemId: seeded.itemA, quantity: 1 }], preferCredit: true,
    })
    if (!result.ok)
      throw new Error(result.reason)
    expect(result.issue.status).toBe('needs_review')
    const row = (await openAdminOrderIssues()).find(issue => issue.id === result.issue.id)
    expect(row?.reviewReason).toBe('new_buyer')
    expect(row?.reviewDetail).toBeNull()
  })

  test('rechecks an uncertain refund without issuing another Stripe request after the idempotency window', async () => {
    const { issue, intent, orderId } = await reportPaidIssue()
    let refund: Awaited<ReturnType<IssueRefundProvider['create']>> | undefined
    let writes = 0
    const provider: IssueRefundProvider = {
      intent: async () => intent,
      refunds: async () => refund ? [refund] : [],
      create: async () => { writes++; throw new Error('Recheck must not write to Stripe') },
    }
    database.connection().query('UPDATE order_issues SET refund_attempt = ? WHERE id = ?').run(crypto.randomUUID(), issue.id)
    await reconcileOrderIssueRefund(issue.id, Date.now() - 24 * 3600_000, 0, false, async () => provider)
    assertDatabaseHas('order_issues', { id: issue.id, status: 'refund_uncertain' })
    assertDatabaseMissing('ledger_entries', { order_id: orderId, kind: 'refund' })

    expect(await recheckOrderIssueRefund(issue.id)).toBe(true)
    refund = {
      id: 're_found', amount: refundAmount, currency: 'usd', payment_intent: intent.id,
      status: 'succeeded', metadata: { tipamiOrderIssue: issue.uuid },
    }
    await reconcileOrderIssueRefund(issue.id, Date.now(), 0, true, async () => provider)
    assertDatabaseHas('order_issues', { id: issue.id, stripe_refund_id: refund.id, status: 'refunded' })
    expect(writes).toBe(0)
  })

  test('a delivered but unpaid pickup can be reordered without offering an ineligible issue report', async () => {
    const seeded = await seedBuyerOrder({ orderType: 'PICKUP', paid: false })
    expect(await listOrderIssues(seeded.trackingToken, seeded.buyer)).toMatchObject({
      ok: true,
      canReport: false,
      reportableItems: [],
      reorderOrderId: seeded.orderId,
    })
  })

  test('lists reportable lines for the buyer and credits the selected quantities across lines', async () => {
    const seeded = await seedBuyerOrder({ subtotalCents: 5800, taxCents: 0, secondItemQuantity: 3 })

    const denied = await listOrderIssues(seeded.trackingToken, { visitorToken: 'another-buyer', userId: null })
    expect(denied).toMatchObject({ ok: false, status: 403 })
    const listed = await listOrderIssues(seeded.trackingToken, seeded.buyer)
    expect(listed).toMatchObject({
      ok: true,
      canReport: true,
      reorderOrderId: seeded.orderId,
      reportableItems: [
        { id: seeded.itemA, name: 'Spicy Ramen', quantity: 1 },
        { id: seeded.itemOut, name: 'Sold Out Special', quantity: 3 },
      ],
    })

    const result = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemOut, quantity: 2 }, { orderItemId: seeded.itemA, quantity: 1 }],
      preferCredit: true,
    })
    expect(result).toMatchObject({ ok: true, issue: { status: 'credit_issued', approvedCents: 4400 } })

    // Credit costs whoever caused the problem what a refund would have, and the platform holds it until it is spent.
    const funding = () => database.connection().query(`
      SELECT party_type, SUM(amount_cents) AS cents FROM ledger_entries
      WHERE order_id = ? GROUP BY party_type HAVING cents <> 0 ORDER BY party_type
    `).all(seeded.orderId)
    expect(funding()).toEqual([{ party_type: 'business', cents: -4400 }, { party_type: 'platform', cents: 4400 }])
  })

  test('rejects malformed, duplicate, and foreign line selections without creating a claim', async () => {
    const seeded = await seedBuyerOrder({ secondItemQuantity: 3 })
    const other = await seedBuyerOrder()
    const invalidSelections = [
      [{ orderItemId: seeded.itemOut, quantity: 1.5 }],
      [{ orderItemId: seeded.itemOut, quantity: 4 }],
      [{ orderItemId: seeded.itemOut, quantity: 0 }],
      [{ orderItemId: seeded.itemOut, quantity: 1 }, { orderItemId: seeded.itemOut, quantity: 1 }],
      [{ orderItemId: seeded.itemOut, quantity: 1 }, { orderItemId: other.itemA, quantity: 1 }],
    ]
    for (const affectedItems of invalidSelections) {
      const result = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
        category: 'wrong_item',
        affectedItems,
        preferCredit: true,
      })
      expect(result).toMatchObject({ ok: false, status: 422 })
    }
    expect(await listOrderIssues(seeded.trackingToken, seeded.buyer)).toMatchObject({ ok: true, issues: [] })
  })

  test('reserves each ordered unit at most once when competing reports arrive together', async () => {
    const seeded = await seedBuyerOrder({ subtotalCents: 5800, taxCents: 0, secondItemQuantity: 3 })
    const report = (quantity: number) => reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemOut, quantity }],
      preferCredit: true,
    })

    const competing = await Promise.all([report(2), report(2)])
    expect(competing.filter(result => result.ok)).toHaveLength(1)
    expect(competing.find(result => !result.ok)).toMatchObject({ status: 409 })
    expect(await report(1)).toMatchObject({ ok: true, issue: { approvedCents: 1400 } })
    expect(await report(1)).toMatchObject({ ok: false, status: 409 })
  })

  test('allocates the discount and inclusive tax once across sequential damaged-item reports', async () => {
    const seeded = await seedBuyerOrder({ taxInclusive: true, taxCents: 479, discountCents: 500 })
    const report = (orderItemId: number) => reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'damaged_in_transit',
      affectedItems: [{ orderItemId, quantity: 1 }],
      preferCredit: true,
    })

    const first = await report(seeded.itemA)
    expect(first).toMatchObject({ ok: true, issue: { approvedCents: 1733, feeRefundCents: 400, taxRefundCents: 277 } })
    const second = await report(seeded.itemOut)
    expect(second).toMatchObject({ ok: true, issue: { approvedCents: 1167, feeRefundCents: 0, taxRefundCents: 186 } })
  })

  test('issues instant store credit when buyer prefers credit', async () => {
    const seeded = await seedBuyerOrder({ status: 'DELIVERED', subtotalCents: 3000, taxCents: 0 })

    const res = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'cold_or_late',
      preferCredit: true,
    })

    expect(res.ok).toBe(true)
    if (!res.ok)
      return

    expect(res.issue.resolutionType).toBe('credit')
    expect(res.issue.status).toBe('credit_issued')
    expect(res.issue.approvedCents).toBe(750) // 25% of 3000

    assertDatabaseHas('store_credits', {
      customer_id: seeded.customerId,
      order_id: seeded.orderId,
      amount_cents: 750,
    })

    expect(await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'cold_or_late',
      preferCredit: true,
    })).toMatchObject({ ok: false, status: 409 })

    const rest = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemA }, { orderItemId: seeded.itemOut }],
      preferCredit: true,
    })
    expect(rest).toMatchObject({ ok: true, issue: { status: 'credit_issued', approvedCents: 2250 } })
    if (rest.ok) {
      const row = database.connection().query('SELECT affected_items_json FROM order_issues WHERE id = ?')
        .get(rest.issue.id) as { affected_items_json: string }
      expect(JSON.parse(row.affected_items_json)).toEqual([
        { orderItemId: seeded.itemA, quantity: 1, cents: 1200 },
        { orderItemId: seeded.itemOut, quantity: 1, cents: 1050 },
      ])
    }
  })

  test('routes high-velocity repeat claims to manual review and allows admin resolution', async () => {
    const seeded = await seedBuyerOrder({ status: 'DELIVERED', subtotalCents: 3000, taxCents: 0 })

    // Seed 3 prior claims in the last 30 days to trigger risk score >= 55
    for (let i = 0; i < 3; i++) {
      database.seed('order_issues', [{
        uuid: crypto.randomUUID(),
        order_id: seeded.orderId,
        customer_id: seeded.customerId,
        category: 'cold_or_late',
        requested_cents: 100,
        approved_cents: 100,
        status: 'credit_issued',
        resolution_type: 'credit',
        fault_party: 'platform',
        created_at: new Date().toISOString(),
      }])
    }

    const flagged = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemA, quantity: 1 }],
      photoUuid: crypto.randomUUID(),
    })

    expect(flagged.ok).toBe(true)
    if (!flagged.ok)
      return

    expect(flagged.issue.resolutionType).toBe('pending_review')
    expect(flagged.issue.status).toBe('needs_review')
    expect(flagged.issue.approvedCents).toBe(0)

    const pending = await openAdminOrderIssues()
    expect(pending.some(i => i.id === flagged.issue.id)).toBe(true)

    expect(await decideAdminOrderIssue(flagged.issue.id, 'approve')).toMatchObject({ ok: false })
    assertDatabaseHas('order_issues', { id: flagged.issue.id, status: 'needs_review' })

    const resolved = await decideAdminOrderIssue(flagged.issue.id, 'approve_credit')
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.issue.status).toBe('credit_issued')
      expect(resolved.issue.approvedCents).toBe(1600)
    }
  })
})

describe('self-serve claims cannot be farmed', () => {
  const missingRamen = (seeded: { itemA: number }, extra: Partial<Parameters<typeof reportOrderIssue>[2]> = {}) => ({
    category: 'missing_item' as const, affectedItems: [{ orderItemId: seeded.itemA, quantity: 1 }], ...extra,
  })
  function seedRecentClaims(orderId: number, customerId: number, count: number) {
    for (let i = 0; i < count; i++) {
      database.seed('order_issues', [{ uuid: crypto.randomUUID(), order_id: orderId, customer_id: customerId, category: 'cold_or_late',
        requested_cents: 100, approved_cents: 100, status: 'credit_issued', resolution_type: 'credit', fault_party: 'platform' }])
    }
  }

  test('never refunds or credits an order nobody paid for', async () => {
    const seeded = await seedBuyerOrder({ paid: false })
    expect(await reportOrderIssue(seeded.trackingToken, seeded.buyer, missingRamen(seeded, { preferCredit: true })))
      .toMatchObject({ ok: false, status: 409 })
    assertDatabaseMissing('order_issues', { order_id: seeded.orderId })
    assertDatabaseMissing('store_credits', { order_id: seeded.orderId })

    database.connection().query(`UPDATE orders SET status = 'PROCESSING' WHERE id = ?`).run(seeded.orderId)
    // Its amounts cannot be worked out again, so there is no right price to change it to.
    expect(await proposeSubstitution({ businessSlug: seeded.slug, orderId: seeded.orderId, orderItemId: seeded.itemA, replacementProductId: null, note: 'Sold out' }))
      .toMatchObject({ ok: false, status: 409 })
    assertDatabaseMissing('store_credits', { order_id: seeded.orderId })
  })

  test('sends a first claim from a buyer with no earlier paid order to a person', async () => {
    const seeded = await seedBuyerOrder({ established: false })
    expect(await reportOrderIssue(seeded.trackingToken, seeded.buyer, missingRamen(seeded, { preferCredit: true })))
      .toMatchObject({ ok: true, issue: { status: 'needs_review', approvedCents: 0 } })
    assertDatabaseHas('order_issues', { order_id: seeded.orderId, review_reason: 'new_buyer' })
    assertDatabaseMissing('store_credits', { order_id: seeded.orderId })
  })

  test('reviews what the risk score would only allow as credit instead of crediting it', async () => {
    const seeded = await seedBuyerOrder({ subtotalCents: 3000, taxCents: 0 })
    seedRecentClaims(seeded.orderId, seeded.customerId, 2)
    const claim = { category: 'missing_item' as const, affectedItems: [{ orderItemId: seeded.itemA, quantity: 1 }, { orderItemId: seeded.itemOut, quantity: 1 }] }
    expect(await reportOrderIssue(seeded.trackingToken, seeded.buyer, claim))
      .toMatchObject({ ok: true, issue: { status: 'needs_review', resolutionType: 'pending_review', approvedCents: 0 } })
    assertDatabaseHas('order_issues', { order_id: seeded.orderId, review_reason: 'claim_risk' })
    assertDatabaseMissing('store_credits', { order_id: seeded.orderId })
  })

  test('sends a high-value claim to a person whatever the history', async () => {
    const seeded = await seedBuyerOrder({ subtotalCents: 5800, taxCents: 0, secondItemQuantity: 3 })
    const claim = { category: 'missing_item' as const, preferCredit: true,
      affectedItems: [{ orderItemId: seeded.itemA, quantity: 1 }, { orderItemId: seeded.itemOut, quantity: 3 }] }
    expect(await reportOrderIssue(seeded.trackingToken, seeded.buyer, claim))
      .toMatchObject({ ok: true, issue: { status: 'needs_review', requestedCents: 5800 } })
    assertDatabaseHas('order_issues', { order_id: seeded.orderId, review_reason: 'high_value_claim' })
    assertDatabaseMissing('store_credits', { order_id: seeded.orderId })
  })

  test('counts claims across a buyer who returns with a new browser but the same card or address', async () => {
    const first = await seedBuyerOrder({ deliveryAddress: '9 Harbor Lane, Santa Monica 90401' })
    database.connection().query(`UPDATE payments SET payment_fingerprint = 'fp_samecard' WHERE customer_id = ?`).run(first.customerId)
    seedRecentClaims(first.orderId, first.customerId, 3)

    const sameCard = await seedBuyerOrder()
    database.connection().query(`UPDATE payments SET payment_fingerprint = 'fp_samecard' WHERE order_id = ?`).run(sameCard.orderId)
    expect(await reportOrderIssue(sameCard.trackingToken, sameCard.buyer, missingRamen(sameCard)))
      .toMatchObject({ ok: true, issue: { status: 'needs_review' } })

    const sameDoor = await seedBuyerOrder({ deliveryAddress: ' 9 harbor lane, Santa Monica 90401' })
    expect(await reportOrderIssue(sameDoor.trackingToken, sameDoor.buyer, missingRamen(sameDoor)))
      .toMatchObject({ ok: true, issue: { status: 'needs_review' } })

    const stranger = await seedBuyerOrder()
    expect(await reportOrderIssue(stranger.trackingToken, stranger.buyer, missingRamen(stranger)))
      .toMatchObject({ ok: true, issue: { status: 'refund_pending' } })
  })

  test('takes a never-delivered claim only once the order is delivered or well overdue', async () => {
    const onTheWay = await seedBuyerOrder({ status: 'OUT_FOR_DELIVERY' })
    database.connection().query(`UPDATE orders SET created_at = datetime('now', '-20 minutes'), estimated_delivery_time = '35' WHERE id = ?`).run(onTheWay.orderId)
    expect(await reportOrderIssue(onTheWay.trackingToken, onTheWay.buyer, { category: 'never_delivered' }))
      .toMatchObject({ ok: false, status: 409 })

    database.connection().query(`UPDATE orders SET created_at = datetime('now', '-3 hours') WHERE id = ?`).run(onTheWay.orderId)
    expect(await reportOrderIssue(onTheWay.trackingToken, onTheWay.buyer, { category: 'never_delivered' }))
      .toMatchObject({ ok: true, issue: { status: 'needs_review' } })
    assertDatabaseHas('order_issues', { order_id: onTheWay.orderId, review_reason: 'delivery_overdue' })
  })

  test('reviews a never-delivered claim against a PIN handover or a drop-off photo', async () => {
    const withPin = await seedBuyerOrder()
    database.connection().query(`UPDATE orders SET dropoff_pin_code = '4821' WHERE id = ?`).run(withPin.orderId)
    expect(await reportOrderIssue(withPin.trackingToken, withPin.buyer, { category: 'never_delivered' }))
      .toMatchObject({ ok: true, issue: { status: 'needs_review' } })
    assertDatabaseHas('order_issues', { order_id: withPin.orderId, review_reason: 'delivery_proof' })

    const withPhoto = await seedBuyerOrder()
    database.seed('order_photos', [{ uuid: crypto.randomUUID(), order_id: withPhoto.orderId, kind: 'dropoff', uploader: 'courier', path: 'orders/x.jpg', mime: 'image/jpeg' }])
    expect(await reportOrderIssue(withPhoto.trackingToken, withPhoto.buyer, { category: 'never_delivered' }))
      .toMatchObject({ ok: true, issue: { status: 'needs_review' } })
    assertDatabaseHas('order_issues', { order_id: withPhoto.orderId, review_reason: 'delivery_proof' })

    const noProof = await seedBuyerOrder({ subtotalCents: 1600, taxCents: 0 })
    expect(await reportOrderIssue(noProof.trackingToken, noProof.buyer, { category: 'never_delivered' }))
      .toMatchObject({ ok: true, issue: { status: 'refund_pending' } })
  })

  test('reads the paying card or bank account fingerprint from an expanded intent', () => {
    expect(paymentInstrumentFingerprint({ payment_method: { card: { fingerprint: 'fp_card' } } as never })).toBe('fp_card')
    expect(paymentInstrumentFingerprint({ payment_method: { sepa_debit: { fingerprint: 'fp_iban' } } as never })).toBe('fp_iban')
    expect(paymentInstrumentFingerprint({ payment_method: 'pm_unexpanded' })).toBeNull()
    expect(paymentInstrumentFingerprint({})).toBeNull()
  })

  test('refuses to approve money for an unpaid order from the review queue', async () => {
    const seeded = await seedBuyerOrder({ established: false })
    const flagged = await reportOrderIssue(seeded.trackingToken, seeded.buyer, missingRamen(seeded))
    if (!flagged.ok)
      throw new Error(flagged.reason)
    database.connection().query(`DELETE FROM payments WHERE order_id = ?`).run(seeded.orderId)
    expect(await decideAdminOrderIssue(flagged.issue.id, 'approve_credit')).toMatchObject({ ok: false, status: 409 })
    assertDatabaseMissing('store_credits', { order_id: seeded.orderId })
  })
})

describe('kitchen out-of-stock substitutions', () => {
  test('proposes a cheaper replacement and issues instant wallet credit for the difference on accept', async () => {
    const seeded = await seedBuyerOrder({ status: 'PROCESSING' })

    const proposed = await proposeSubstitution({
      businessSlug: seeded.slug,
      orderId: seeded.orderId,
      orderItemId: seeded.itemA,
      replacementProductId: seeded.prodB,
      note: 'Out of spicy broth, can swap to Miso Soup',
    })

    expect(proposed.ok).toBe(true)
    if (!proposed.ok)
      return

    expect(proposed.substitution.deltaCents).toBe(-500)
    expect(proposed.substitution.status).toBe('proposed')

    const accepted = await respondToSubstitution(seeded.trackingToken, seeded.buyer, proposed.substitution.uuid, true)
    expect(accepted.ok).toBe(true)
    if (!accepted.ok)
      return

    expect(accepted.substitution.status).toBe('accepted')
    // The 5.00 difference and its share of the tax.
    expect(accepted.creditIssuedCents).toBe(539)

    assertDatabaseHas('order_items', { id: seeded.itemA, product_id: seeded.prodB, product_name: 'Miso Soup' })
    assertDatabaseHas('store_credits', { customer_id: seeded.customerId, amount_cents: 539 })

    const list = await orderSubstitutionsFor(seeded.orderId)
    expect(list).toHaveLength(1)
  })

  test('supports single-item 86 removal without cancelling the entire order', async () => {
    const seeded = await seedBuyerOrder({ status: 'PENDING' })

    const proposed = await proposeSubstitution({
      businessSlug: seeded.slug,
      orderId: seeded.orderId,
      orderItemId: seeded.itemA,
      replacementProductId: null,
      note: 'Sold out for tonight',
    })

    expect(proposed.ok).toBe(true)
    if (!proposed.ok)
      return

    const accepted = await respondToSubstitution(seeded.trackingToken, seeded.buyer, proposed.substitution.uuid, true)
    expect(accepted.ok).toBe(true)
    if (!accepted.ok)
      return

    expect(accepted.substitution.status).toBe('removed')
    // The dish and its share of the tax.
    expect(accepted.creditIssuedCents).toBe(1723)
  })
})

describe('dine-in rounds settle through their table tab', () => {
  test('refuses an issue on an unpaid tab and credits one once the tab is paid', async () => {
    const seeded = await seedBuyerOrder({ orderType: 'DINE_IN', deliveryFee: 0, tipAmount: 0, paid: false, tab: { status: 'awaiting_payment', paidCents: 0 } })
    const report = () => reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item', affectedItems: [{ orderItemId: seeded.itemA, quantity: 1 }], preferCredit: true,
    })

    expect(await report()).toMatchObject({ ok: false, status: 409 })
    assertDatabaseMissing('order_issues', { order_id: seeded.orderId })

    database.connection().query(`UPDATE tabs SET status = 'closed', paid_cents = total_cents WHERE id = ?`).run(seeded.tabId)
    expect(await report()).toMatchObject({ ok: true, issue: { orderId: seeded.orderId } })
  })

  test('a round whose table share the restaurant refunded is not paid back again', async () => {
    const seeded = await seedBuyerOrder({ orderType: 'DINE_IN', deliveryFee: 0, serviceFee: 0, taxCents: 0, tipAmount: 0, paid: false, tab: { status: 'closed', paidCents: 3000 } })
    const [share] = database.seed('dine_tab_shares', [{
      uuid: crypto.randomUUID(), tab_id: seeded.tabId, share_number: 1, amount_cents: 1500, currency: 'usd', paid_at: 1_700_000_000, stripe_payment_id: 'pi_share',
    }])
    database.seed('dine_share_refunds', [{
      uuid: crypto.randomUUID(), dine_tab_share_id: share, state: 'refunded', requested_at: 1_700_000_100, amount_cents: 1500, currency: 'usd', allocation: JSON.stringify([{ orderId: seeded.orderId, cents: 1500 }]),
    }])
    const report = (items: number[], category: 'missing_item' | 'wrong_item' = 'missing_item') => reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category, affectedItems: items.map(orderItemId => ({ orderItemId, quantity: 1 })), preferCredit: true,
    })

    // 30.00 was served and 15.00 is already back, so both dishes are more than is left.
    expect(await report([seeded.itemA, seeded.itemOut])).toMatchObject({ ok: false, status: 409 })
    // One dish still fits, but a person looks at it first.
    const claim = await report([seeded.itemOut])
    if (!claim.ok)
      throw new Error(claim.reason)
    expect(claim.issue.status).toBe('needs_review')
    assertDatabaseMissing('store_credits', { order_id: seeded.orderId })

    const { id } = database.connection().query('SELECT id FROM order_issues WHERE order_id = ?').get(seeded.orderId) as { id: number }
    // No card payment belongs to this order, so only credit can be given here.
    expect(await decideAdminOrderIssue(id, 'approve_refund')).toMatchObject({ ok: false, status: 409 })
    expect(await decideAdminOrderIssue(id, 'approve_credit')).toMatchObject({ ok: true })
    assertDatabaseHas('store_credits', { order_id: seeded.orderId, amount_cents: 1400 })
  })

  test('reprices an unpaid round on a substitution and credits a paid one', async () => {
    const round = priceOrder({ lines: [{ unitPriceCents: 1600, quantity: 1 }, { unitPriceCents: 1400, quantity: 1 }], fulfilment: 'dine_in', distanceMeters: 0, taxRatePercent: 0, taxMode: 'exclusive', platformFeePercent: platformFeePercent() } as never)
    const unpaid = await seedBuyerOrder({ status: 'PROCESSING', orderType: 'DINE_IN', deliveryFee: 0, tipAmount: 0, taxCents: 0, serviceFee: round.serviceFeeCents, paid: false, tab: { status: 'open', paidCents: 0 } })
    const before = database.connection().query('SELECT subtotal_cents, total_amount FROM orders WHERE id = ?').get(unpaid.orderId) as { subtotal_cents: number, total_amount: number }
    const proposed = await proposeSubstitution({ businessSlug: unpaid.slug, orderId: unpaid.orderId, orderItemId: unpaid.itemA, replacementProductId: null, note: 'Sold out' })
    if (!proposed.ok)
      throw new Error(proposed.reason)
    expect(await respondToSubstitution(unpaid.trackingToken, unpaid.buyer, proposed.substitution.uuid, true))
      .toMatchObject({ ok: true, creditIssuedCents: 0 })
    const after = database.connection().query('SELECT subtotal_cents, service_fee_cents, total_amount FROM orders WHERE id = ?').get(unpaid.orderId) as { subtotal_cents: number, service_fee_cents: number, total_amount: number }
    expect(after.subtotal_cents).toBe(before.subtotal_cents - 1600)
    expect(after.total_amount).toBe(after.subtotal_cents + after.service_fee_cents)
    assertDatabaseMissing('store_credits', { order_id: unpaid.orderId })

    const paid = await seedBuyerOrder({ status: 'PROCESSING', orderType: 'DINE_IN', deliveryFee: 0, tipAmount: 0, paid: false, tab: { status: 'closed', paidCents: 3370 } })
    const offered = await proposeSubstitution({ businessSlug: paid.slug, orderId: paid.orderId, orderItemId: paid.itemA, replacementProductId: null, note: 'Sold out' })
    if (!offered.ok)
      throw new Error(offered.reason)
    expect(await respondToSubstitution(paid.trackingToken, paid.buyer, offered.substitution.uuid, true))
      .toMatchObject({ ok: true, creditIssuedCents: 1739 })
  })
})

describe('buyer-to-kitchen live messaging', () => {
  test('exchanges messages between buyer and kitchen while order is active', async () => {
    const seeded = await seedBuyerOrder({ status: 'PROCESSING' })

    const sent = await sendBuyerKitchenMessage(seeded.trackingToken, seeded.buyer, 'Please keep peanuts off the side salad.')
    expect(sent.ok).toBe(true)
    if (sent.ok)
      expect(sent.data.messages).toHaveLength(1)

    const reply = await sendMerchantKitchenMessage(seeded.slug, seeded.orderId, 'Got it, peanut-free prep noted!')
    expect(reply.ok).toBe(true)
    if (reply.ok)
      expect(reply.data.messages).toHaveLength(2)

    // The same line sent again after a lost answer, and the same words said twice on purpose.
    for (const [key, count] of [['line-key-1', 3], ['line-key-1', 3], ['line-key-2', 4]] as const) {
      expect(await sendBuyerKitchenMessage(seeded.trackingToken, seeded.buyer, 'Thank you!', key))
        .toMatchObject({ ok: true, data: { messages: { length: count } } })
    }
    expect(await sendMerchantKitchenMessage(seeded.slug, seeded.orderId, 'Any time', 'line-key-1'))
      .toMatchObject({ ok: true, data: { messages: { length: 5 } } })

    const buyerView = await buyerKitchenThread(seeded.trackingToken, seeded.buyer)
    const merchantView = await merchantKitchenThread(seeded.slug, seeded.orderId)
    expect(buyerView.ok).toBe(true)
    expect(merchantView.ok).toBe(true)
    if (buyerView.ok)
      expect(buyerView.data.messages[1]?.sender).toBe('merchant')
  })
})

describe('native Apple Pay and Google Pay payment sheet', () => {
  test('builds an itemized native PaymentSheet payload using sandbox checkout provider', async () => {
    const seeded = await seedBuyerOrder({ status: 'PENDING', paid: false })

    const mockProvider = async () => ({
      publishableKey: 'pk_test_tipami_native',
      create: async (order: { id: number, uuid: string, total_amount: number, currency: string }) => ({
        id: 'pi_test_native_123',
        livemode: false,
        amount: order.total_amount,
        amount_received: 0,
        currency: order.currency.toLowerCase(),
        metadata: { orderId: String(order.id), orderUuid: order.uuid },
        status: 'requires_payment_method' as const,
        client_secret: 'pi_test_native_123_secret_abc',
      }),
      retrieve: async () => ({
        id: 'pi_test_native_123',
        livemode: false,
        amount: 4070,
        amount_received: 0,
        currency: 'usd',
        metadata: { orderId: String(seeded.orderId), orderUuid: seeded.orderUuid },
        status: 'requires_payment_method' as const,
        client_secret: 'pi_test_native_123_secret_abc',
      }),
    })

    const res = await prepareNativePaymentSheet(seeded.orderId, seeded.buyer, mockProvider)
    expect(res.ok).toBe(true)
    if (!res.ok)
      return

    expect(res.sheet.clientSecret).toBe('pi_test_native_123_secret_abc')
    expect(res.sheet.publishableKey).toBe('pk_test_tipami_native')
    expect(res.sheet.countryCode).toBe('US')
    expect(res.sheet.currencyCode).toBe('USD')
    expect(res.sheet.lineItems.some(l => l.label.includes('100% to courier'))).toBe(true)

    // Loyalty reward discounts are represented in PaymentSheet line items.
    database.connection().query('UPDATE orders SET subtotal_cents = subtotal_cents + 250, loyalty_discount_cents = 250 WHERE id = ?').run(seeded.orderId)
    const loyaltyRes = await prepareNativePaymentSheet(seeded.orderId, seeded.buyer, mockProvider)
    expect(loyaltyRes.ok).toBe(true)
    if (loyaltyRes.ok) {
      expect(loyaltyRes.sheet.lineItems).toContainEqual({ label: 'Loyalty reward', amountCents: -250 })
    }

    // Already-paid orders return 409 instead of creating a duplicate PaymentSheet.
    const paidProvider = async () => ({
      ...(await mockProvider()),
      retrieve: async () => ({
        id: 'pi_test_native_123',
        livemode: false,
        amount: 4070,
        amount_received: 4070,
        currency: 'usd',
        metadata: { orderId: String(seeded.orderId), orderUuid: seeded.orderUuid },
        status: 'succeeded' as const,
        client_secret: 'pi_test_native_123_secret_abc',
      }),
    })
    const alreadyPaid = await prepareNativePaymentSheet(seeded.orderId, seeded.buyer, paidProvider)
    expect(alreadyPaid).toMatchObject({ ok: false, status: 409 })
  })
})
