import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { t } from '../../app/Actions/Locale/translate'
import { marketplaceOverview } from '../../app/Actions/Admin/marketplace-overview'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import type { OrderRefundProvider } from '../../app/Actions/Order/refund'
import type { CheckoutProvider } from '../../app/Actions/Payment/checkout'
import type { ReadConnectFunds } from '../../app/Actions/Payment/order-connect'
import { retryDeliveryCancellationPayment } from '../../app/Actions/Delivery/cancel'
import { captureOrderWalletCredit, reserveOrderWalletCredit, walletCreditBalance } from '../../app/Actions/Loyalty/wallet-credit'
import { advanceOrder, boardFor } from '../../app/Actions/Merchant/board'
import { recordPayout, statementFor } from '../../app/Actions/Money/statements'
import { ordersForBuyer } from '../../app/Actions/Order/api'
import { cancellationPaymentForOrder, cancellationPayments, recordOrderCancellation, retryCancellationPayment } from '../../app/Actions/Order/cancel'
import { listOrderIssues, openAdminOrderIssues } from '../../app/Actions/Order/issues'
import { reconcileOrderIssueRefund, recordSupportRefundFailure } from '../../app/Actions/Order/issue-refund'
import type { IssueRefundProvider } from '../../app/Actions/Order/issue-refund'
import type { VerifiedGroupPaymentIntent } from '../../app/Actions/Payment/group-card'
import { putGroupLines, startGroupOrder } from '../../app/Actions/Order/group'
import { enableGroupSplitPay, type GroupCardProvider, markGroupSharePaid, myGroupCheckout, prepareGroupCard } from '../../app/Actions/Order/group-split'
import { placeDemoOrder, placeOrder, placePaidGroupOrder, previewOrder } from '../../app/Actions/Order/place'
import { readCancellationRefundEvidence, reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { readSupportRefundSettlement, resolveSupportRefundSettlement } from '../../app/Actions/Order/support-refund-settlement'
import { expireWalletCheckout } from '../../app/Actions/Order/wallet-checkout'
import { readCheckoutAttempt } from '../../app/Actions/Order/checkout-attempt'
import { assessKeys, confirmPayment, connectCheckoutMethods, isOrderSepaEligible, nativeOrderPayment, preparePayment, resumableOrderPayments, settleOrderPaymentEvent } from '../../app/Actions/Payment/checkout'
import { connectTransferBalance } from '../../app/Actions/Payment/connect-transfer-balance'
import { pendingDestinationSettlements, recheckDestinationSettlement } from '../../app/Actions/Payment/destination-settlement'
import { orderConnectPayment, walletTransferGroup } from '../../app/Actions/Payment/order-connect'
import { receiveOrderPaymentWebhook } from '../../app/Actions/Payment/order-webhook'
import { pendingWalletTransfers, recheckWalletTransfer, reconcileWalletTransfer } from '../../app/Actions/Payment/wallet-transfer'
import { reconcileWalletCancellation } from '../../app/Actions/Payment/wallet-transfer-cancellation'
import type { WalletReversal, WalletReversalProvider, WalletTransfer, WalletTransferProvider } from '../../app/Actions/Payment/wallet-transfer-provider'
import { verifyWalletTransferReversal } from '../../app/Actions/Payment/wallet-transfer-reversal'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'
import { reconcileSandboxTransfer } from '../support/sandbox-transfer'

const database = refreshDatabase()

describe('Stripe Connect transfer balance', () => {
  test('reports the card source by currency without adding pending funds or other sources', async () => {
    const result = await connectTransferBalance(async () => ({
      livemode: false,
      available: [
        { currency: 'usd', amount: 926, source_types: { card: -74, bank_account: 1000 } },
        { currency: 'gbp', amount: 500, source_types: { card: 500 } },
      ],
      pending: [{ currency: 'usd', amount: 100936, source_types: { card: 100936 } }],
    }), true, true)
    expect(result).toEqual({ state: 'current', rows: [
      { currency: 'usd', availableCents: -74, pendingCents: 100936 },
      { currency: 'eur', availableCents: 0, pendingCents: 0 },
    ] })
  })

  test('keeps provider errors and live balances out of the sandbox snapshot', async () => {
    const offline = async () => { throw new Error('Stripe is offline') }
    const live = async () => ({ livemode: true, available: [], pending: [] })
    expect(await connectTransferBalance(offline, true, true)).toEqual({ state: 'unavailable' })
    expect(await connectTransferBalance(live, true, true)).toEqual({ state: 'unavailable' })
  })

  test('does not contact Stripe before Connect and its sandbox are configured', async () => {
    let requests = 0
    const read = async () => {
      requests++
      return { livemode: false, available: [], pending: [] }
    }
    expect(await connectTransferBalance(read, false, true)).toEqual({ state: 'disabled' })
    expect(await connectTransferBalance(read, true, false)).toEqual({ state: 'unconfigured' })
    expect(requests).toBe(0)
  })
})

/*
 * Tipami must never take a real payment.
 *
 * The businesses that can be ordered from are invented, so a live key would
 * mean charging a real card on behalf of a restaurant that does not exist.
 * Every other part of the checkout would work fine against a live account,
 * which is exactly why this check is worth a test of its own.
 */
describe('sandbox Connect payment methods', () => {
  test('selects the configured bank redirect only for EUR destination payments', () => {
    const configuration = 'pmc_sandboxFixture'
    const sepaConfiguration = 'pmc_sepaSandboxFixture'
    const card = { allowed_payment_method_types: ['card'] }

    expect(connectCheckoutMethods('EUR', true, configuration)).toEqual({ payment_method_configuration: configuration })
    expect(connectCheckoutMethods('EUR', true, configuration, sepaConfiguration, false)).toEqual({ payment_method_configuration: configuration })
    expect(connectCheckoutMethods('EUR', true, configuration, sepaConfiguration, true)).toEqual({ payment_method_configuration: sepaConfiguration })
    expect(connectCheckoutMethods('EUR', true, undefined, sepaConfiguration, true)).toEqual({ payment_method_configuration: sepaConfiguration })
    expect(connectCheckoutMethods('eur', true)).toEqual(card)
    expect(connectCheckoutMethods('usd', true, configuration, sepaConfiguration, true)).toEqual(card)
    expect(connectCheckoutMethods('eur', false, configuration, sepaConfiguration, true)).toEqual(card)
  })
})

describe('assessKeys', () => {
  test('accepts a matched pair of test keys', () => {
    const result = assessKeys('sk_test_abc123', 'pk_test_abc123')

    expect('reason' in result).toBe(false)
  })

  test('refuses a live secret key', () => {
    const result = assessKeys('sk_live_abc123', 'pk_test_abc123')

    expect('reason' in result).toBe(true)
    expect((result as { reason: string }).reason).toContain('refuses live Stripe keys')
  })

  test('refuses a live publishable key even when the secret is a test key', () => {
    // The publishable key is the one the browser sees. A live one here would
    // mount a real card form against a test intent, which fails confusingly
    // rather than safely.
    const result = assessKeys('sk_test_abc123', 'pk_live_abc123')

    expect('reason' in result).toBe(true)
  })

  test('reports both restricted live keys and live keys with a missing counterpart', () => {
    for (const [secret, publishable] of [['rk_live_fixture', 'pk_test_fixture'], ['sk_live_fixture', ''], ['', 'pk_live_fixture']] as const) {
      const result = assessKeys(secret, publishable)

      expect('reason' in result && result.reason).toContain('refuses live Stripe keys')
      expect('detailKey' in result && result.detailKey).toBe('live_key')
    }
  })

  test('refuses anything that is not recognisably a Stripe test key', () => {
    const cases = [
      ['whatever', 'pk_test_abc'], ['sk_test_abc', 'whatever'], ['sk_', 'pk_'],
      ['sk_test_', 'pk_test_abc'], ['sk_test_abc', 'pk_test_'], ['sk_test_abc', ''], ['sk_test_abc\n', 'pk_test_abc'],
    ] as const
    for (const [secret, publishable] of cases) {
      const result = assessKeys(secret, publishable)
      expect('detailKey' in result && result.detailKey).toBe('invalid_keys')
    }
  })

  test('says so plainly when nothing is configured', () => {
    const result = assessKeys('', '')

    expect((result as { reason: string }).reason).toBe('No payment provider is configured.')
    expect('detailKey' in result && result.detailKey).toBe('no_provider')
  })
})


describe('recording the buyer’s sandbox payment', () => {
  function checkout(walletCents = 0) {
    const buyer = { visitorToken: 'paymentguestbrowser1000', userId: null }
    const [customerId] = database.seed('customers', [{
      name: 'Guest', email: `visitor-${buyer.visitorToken}@demo.tipami.invalid`, avatar: '',
    }])
    const uuid = crypto.randomUUID()
    const [orderId] = database.seed('orders', [{
      uuid, order_type: 'PICKUP', status: 'PENDING', total_amount: 1380, currency: 'EUR', customer_id: customerId,
      checkout_wallet_cents: walletCents,
    }])
    if (walletCents) {
      const [creditId] = database.seed('store_credits', [{
        uuid: crypto.randomUUID(), customer_id: customerId, currency: 'eur', amount_cents: walletCents,
      }])
      database.seed('order_wallet_allocations', [{ order_id: orderId, store_credit_id: creditId, amount_cents: walletCents }])
    }
    const intent: Awaited<ReturnType<CheckoutProvider['retrieve']>> = {
      id: 'pi_checkout_test', livemode: false, amount: 1380 - walletCents, amount_received: 0, currency: 'eur',
      metadata: { orderId: String(orderId), orderUuid: uuid }, status: 'requires_payment_method', client_secret: 'checkout-test-secret',
    }
    return { orderId: orderId!, buyer, intent }
  }

  test('returns a verified bank decline and keeps the original intent payable', async () => {
    const { orderId, buyer, intent } = checkout()
    const error = { code: 'payment_method_customer_decline', payment_method: { type: 'ideal' } }
    Object.assign(intent, { payment_method_types: ['card', 'ideal'], last_payment_error: error })
    const create = spyOn({ create: async () => intent }, 'create')
    const provider: CheckoutProvider = { publishableKey: 'pk_test_checkout', create, retrieve: async () => intent }
    const load = async () => provider

    expect(await preparePayment(orderId, buyer, load)).toMatchObject({
      configured: true, bankRedirect: true, bankDeclined: true, clientSecret: intent.client_secret,
    })
    assertDatabaseHas('payments', { order_id: orderId, status: 'pending', transaction_id: intent.id })

    error.payment_method.type = 'card'
    expect(await preparePayment(orderId, buyer, load)).not.toHaveProperty('bankDeclined')
    expect(create).toHaveBeenCalledTimes(1)
  })

  test('narrows checkout to supported methods on the same Stripe intent before exposing the form', async () => {
    const { orderId, buyer, intent } = checkout()
    intent.id = 'pi_checkout_method_policy'
    intent.payment_method_types = ['card', 'link', 'sepa_debit', 'eps']
    const create = spyOn({ create: async () => intent }, 'create')
    let updatesWork = false
    const excludeMethods = spyOn({
      async excludeMethods(id: string, methods: string[]) {
        expect(id).toBe(intent.id)
        expect(methods).toEqual(['sepa_debit', 'eps'])
        if (!updatesWork)
          throw new Error('Stripe update temporarily unavailable')
        intent.payment_method_types = ['card', 'link']
        return intent
      },
    }, 'excludeMethods')
    const load = async (): Promise<CheckoutProvider> => ({ publishableKey: 'pk_test_checkout', create, retrieve: async () => intent, excludeMethods })

    const unavailable = await preparePayment(orderId, buyer, load)
    expect(unavailable).toMatchObject({ configured: false })
    expect(unavailable).not.toHaveProperty('clientSecret')
    assertDatabaseHas('payments', { order_id: orderId, status: 'pending', transaction_id: intent.id })

    updatesWork = true
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true, clientSecret: intent.client_secret })
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true, clientSecret: intent.client_secret })

    intent.status = 'requires_action'
    intent.payment_method_types = ['card', 'link', 'sepa_debit', 'eps']
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true, clientSecret: intent.client_secret })
    expect(create).toHaveBeenCalledTimes(1)
    expect(excludeMethods).toHaveBeenCalledTimes(2)
  })

  test('captures the reserved wallet only with verified cash and refunds only that cash after cancellation', async () => {
    const { orderId, buyer, intent } = checkout(500)
    intent.id = 'pi_checkoutwallet'
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_checkout',
      create: async () => intent,
      retrieve: async () => intent,
    }
    const load = async () => provider
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true, amountCents: 880 })
    let allocation = await db.selectFrom('order_wallet_allocations').where('order_id', '=', orderId).selectAll().executeTakeFirstOrThrow()
    expect(allocation.captured_at).toBeNull()

    intent.status = 'succeeded'
    intent.amount_received = 879
    expect(await settleOrderPaymentEvent(intent.id, intent.metadata, load)).toBe(false)
    allocation = await db.selectFrom('order_wallet_allocations').where('order_id', '=', orderId).selectAll().executeTakeFirstOrThrow()
    expect(allocation.captured_at).toBeNull()

    intent.amount_received = 880
    expect(await settleOrderPaymentEvent(intent.id, intent.metadata, load)).toBe(true)
    expect(await settleOrderPaymentEvent(intent.id, intent.metadata, load)).toBe(true)
    assertDatabaseHas('payments', { order_id: orderId, amount: 880, status: 'succeeded' })
    allocation = await db.selectFrom('order_wallet_allocations').where('order_id', '=', orderId).selectAll().executeTakeFirstOrThrow()
    expect(allocation.captured_at).toBeGreaterThan(0)

    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
    const refunded: number[] = []
    await reconcileOrderCancellation(cancellation.id, 0, async () => ({
      intent: async () => intent as Awaited<ReturnType<OrderRefundProvider['intent']>>,
      cancel: async () => { throw new Error('The payment already succeeded') },
      refunds: async () => [],
      refund: async (_intent, amount, cancellationId) => {
        refunded.push(amount)
        return { id: 're_walletcash', amount, currency: 'eur', status: 'succeeded', metadata: { tipamiCancellationId: cancellationId } }
      },
    }))
    expect(refunded).toEqual([880])
    assertDatabaseHas('payments', { order_id: orderId, status: 'refunded', refund_amount: 880 })
    assertDatabaseHas('orders', { id: orderId, total_amount: 1380, checkout_wallet_cents: 500 })
    allocation = await db.selectFrom('order_wallet_allocations').where('order_id', '=', orderId).selectAll().executeTakeFirstOrThrow()
    expect(allocation.released_at).toBeGreaterThan(0)
  })

  test('refuses to open Stripe when a mixed-tender reservation no longer covers the selected credit', async () => {
    const { orderId, buyer } = checkout(500)
    await db.updateTable('order_wallet_allocations').set({ released_at: 1 }).where('order_id', '=', orderId).execute()
    const setup = await preparePayment(orderId, buyer, async () => { throw new Error('Stripe must not be reached') })
    expect(setup).toMatchObject({ configured: false, amountCents: 880, reason: t('payment_errors.wallet_unverified') })
    assertDatabaseCount('payments', 0)
  })

  test('an abandoned wallet checkout releases its reservation once after the deadline', async () => {
    const { orderId } = checkout(500)
    const expiresAt = Date.now() + 60_000
    await db.updateTable('orders').set({ requires_checkout_payment: 1, checkout_wallet_expires_at: expiresAt })
      .where('id', '=', orderId).execute()
    const stripe = async () => { throw new Error('A checkout without a Stripe intent must expire without contacting Stripe') }

    expect(await expireWalletCheckout(orderId, expiresAt - 1, stripe)).toBe(false)
    assertDatabaseHas('order_wallet_allocations', { order_id: orderId, released_at: null })
    expect(await expireWalletCheckout(orderId, expiresAt, stripe)).toBe(true)
    expect(await expireWalletCheckout(orderId, expiresAt + 1_000, stripe)).toBe(false)
    assertDatabaseHas('orders', { id: orderId, status: 'CANCELLED' })
    assertDatabaseHas('delivery_cancellations', { order_id: orderId, source: 'checkout', payment_state: 'none' })
    assertDatabaseCount('delivery_cancellations', 1)
    assertDatabaseCount('payments', 0)

    const reservation = await db.selectFrom('order_wallet_allocations').where('order_id', '=', orderId)
      .select(['released_at', 'captured_at', 'amount_cents']).executeTakeFirstOrThrow()
    expect(reservation.released_at).toBeGreaterThan(0)
    expect(reservation.captured_at).toBeNull()
    expect(reservation.amount_cents).toBe(500)
  })

  test('expiry recovers an already paid wallet checkout before deciding whether to release its credit', async () => {
    const { orderId, buyer, intent } = checkout(500)
    const expiresAt = Date.now() + 60_000
    await db.updateTable('orders').set({
      requires_checkout_payment: 1, checkout_wallet_expires_at: expiresAt,
    }).where('id', '=', orderId).execute()
    intent.id = 'pi_expiringwallet'
    const load = async (): Promise<CheckoutProvider> => ({
      publishableKey: 'pk_test_checkout', create: async () => intent, retrieve: async () => intent,
    })
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true, amountCents: 880 })

    intent.status = 'succeeded'
    intent.amount_received = 880
    expect(await expireWalletCheckout(orderId, expiresAt, (id, metadata) => settleOrderPaymentEvent(id, metadata, load))).toBe(false)
    assertDatabaseHas('orders', { id: orderId, status: 'PENDING' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'succeeded', amount: 880 })
    assertDatabaseCount('delivery_cancellations', 0)
  })

  test('reuses one stored intent and keeps settled status on a later checkout request', async () => {
    const { orderId, buyer, intent } = checkout()
    let created = 0
    let retrieved = 0
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_checkout',
      create: async () => { created++; return { ...intent } },
      retrieve: async () => { retrieved++; return { ...intent } },
    }
    const load = async () => provider
    const starting = await Promise.all([preparePayment(orderId, buyer, load), preparePayment(orderId, buyer, load)])
    expect(starting).toMatchObject([
      { configured: true, transactionId: intent.id, clientSecret: intent.client_secret, paymentPreference: 'card' },
      { configured: true, transactionId: intent.id, clientSecret: intent.client_secret, paymentPreference: 'card' },
    ])
    expect(database.connection().query('SELECT COUNT(*) AS count FROM payments').get()).toEqual({ count: 1 })
    const previousCreations = created
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true, clientSecret: intent.client_secret })
    expect(created).toBe(previousCreations)
    expect(retrieved).toBeGreaterThan(0)

    intent.status = 'succeeded'
    intent.amount_received = intent.amount
    expect(await confirmPayment(intent.id, { ...buyer, expectedOrderId: orderId + 1 }, load)).toMatchObject({ ok: false, status: 404 })
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, status: 'pending' })
    expect(await confirmPayment(intent.id, { ...buyer, expectedOrderId: orderId }, load)).toEqual({ ok: true })
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: false, paid: true, publishableKey: '' })

    intent.status = 'requires_payment_method'
    const stale = await preparePayment(orderId, buyer, load)
    expect(stale?.clientSecret).toBeUndefined()
    expect(created).toBe(previousCreations)
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, amount: 1380, status: 'succeeded' })
  })

  test('resumes a wallet checkout using the order’s choice and the existing intent', async () => {
    const { orderId, buyer, intent } = checkout()
    database.connection().query("UPDATE orders SET payment_preference = 'wallet' WHERE id = ?").run(orderId)
    let creations = 0
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_checkout',
      create: async () => { creations++; return intent },
      retrieve: async () => intent,
    }
    const load = async () => provider

    await preparePayment(orderId, buyer, load)
    expect(await preparePayment(orderId, { ...buyer }, load)).toMatchObject({
      configured: true, clientSecret: intent.client_secret, paymentPreference: 'wallet',
    })
    expect(creations).toBe(1)
  })

  test('rejects another order or a different amount, currency or live payment', async () => {
    const { orderId, buyer, intent } = checkout()
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_checkout',
      create: async () => ({ ...intent }),
      retrieve: async () => ({ ...intent }),
    }
    const load = async () => provider
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true })

    intent.status = 'succeeded'
    intent.amount_received = intent.amount
    const settled = { ...intent, metadata: { ...intent.metadata } }
    for (const changes of [
      { metadata: { orderId: String(orderId + 1), orderUuid: settled.metadata.orderUuid! } },
      { metadata: { orderId: settled.metadata.orderId!, orderUuid: 'other-order' } },
      { currency: 'usd' },
      { amount_received: settled.amount - 1 },
      { amount: settled.amount + 1, amount_received: settled.amount + 1 },
      { livemode: true },
    ]) {
      Object.assign(intent, settled, changes)
      expect(await confirmPayment(intent.id, buyer, load)).toMatchObject({ ok: false, status: 422 })
      expect((await preparePayment(orderId, buyer, load))?.clientSecret).toBeUndefined()
    }
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, status: 'pending' })
  })

  test('retains the provider reference without opening checkout when the order closes', async () => {
    const { orderId, buyer, intent } = checkout()
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_checkout',
      create: async () => {
        database.connection().query("UPDATE orders SET status = 'CANCELLED' WHERE id = ?").run(orderId)
        database.seed('delivery_cancellations', [{ uuid: crypto.randomUUID(), order_id: orderId, payment_state: 'none' }])
        return { ...intent }
      },
      retrieve: async () => { throw new Error('A closed checkout should not reach Stripe') },
    }
    const load = async () => provider
    const setup = await preparePayment(orderId, buyer, load)
    expect(setup).toMatchObject({ configured: false, reason: 'This order is closed for payment.' })
    expect(setup?.clientSecret).toBeUndefined()
    expect(await confirmPayment(intent.id, buyer, load)).toMatchObject({ ok: false, status: 409 })
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, status: 'pending' })
    assertDatabaseHas('delivery_cancellations', { order_id: orderId, payment_state: 'pending' })
    assertDatabaseHas('jobs', { queue: 'delivery-refunds' })
  })

  function cancelledCheckout() {
    const { orderId, intent } = checkout()
    database.connection().query("UPDATE orders SET status = 'CANCELLED' WHERE id = ?").run(orderId)
    const [stopId] = database.seed('delivery_stops', [{ order_id: orderId, type: 'pickup', status: 'failed', address: '12 Main Street' }])
    const [id] = database.seed('delivery_cancellations', [{
      uuid: crypto.randomUUID(), order_id: orderId, delivery_stop_id: stopId, payment_state: 'pending',
    }])
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, amount: intent.amount, transaction_id: intent.id,
      currency: 'EUR', payment_provider: 'stripe', method: 'creditCard', status: 'pending',
    }])
    const providerIntent: Awaited<ReturnType<OrderRefundProvider['intent']>> = {
      ...intent, transfer_data: null, latest_charge: null, application_fee_amount: null,
    }
    return { cancellationId: id!, orderId, stopId: stopId!, intent: providerIntent }
  }

  test('keeps an uncaptured payment out of the refund ledger after Stripe cancels the intent', async () => {
    const { cancellationId, orderId, intent } = cancelledCheckout()
    const provider: OrderRefundProvider = {
      intent: async () => intent,
      cancel: async id => ({ ...intent, id, status: 'canceled' }),
      refunds: async () => { throw new Error('An uncaptured intent has no refunds') },
      refund: async () => { throw new Error('An uncaptured intent cannot be refunded') },
    }
    await reconcileOrderCancellation(cancellationId, 0, async () => provider)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'none' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'failed', refund_amount: 0 })
  })

  test.each(['expired_or_canceled_card', 'lost_or_stolen_card', 'charge_for_pending_refund_disputed'])(
    'rechecks a cancellation refund with %s without trying the original card again', async (failureReason) => {
      const { cancellationId, stopId, intent } = cancelledCheckout()
      intent.status = 'succeeded'
      intent.amount_received = intent.amount
      const cancellation = await db.selectFrom('delivery_cancellations').where('id', '=', cancellationId).select('uuid').executeTakeFirstOrThrow()
      if (typeof cancellation.uuid !== 'string')
        throw new Error('Missing cancellation UUID')
      const failure = {
        id: 're_cannotretry', payment_intent: intent.id, currency: intent.currency, amount: intent.amount,
        status: 'failed', failure_reason: failureReason, metadata: { tipamiCancellationId: cancellation.uuid },
      }
      let refundCalls = 0
      const load = async (): Promise<OrderRefundProvider> => ({
        intent: async () => intent,
        cancel: async () => { throw new Error('The intent is already captured') },
        refunds: async () => [failure],
        refund: async () => { refundCalls++; return failure },
      })
      await reconcileOrderCancellation(cancellationId, 1, load)
      expect(await readCancellationRefundEvidence(cancellationId, load)).toEqual({
        state: 'verified', currency: 'eur', capturedCents: intent.amount, refundedCents: 0, pendingCents: 0, retryableCents: 0,
        cardUnavailable: failureReason !== 'charge_for_pending_refund_disputed',
        disputed: failureReason === 'charge_for_pending_refund_disputed',
      })
      expect(await retryDeliveryCancellationPayment(stopId)).toBe(true)
      await reconcileOrderCancellation(cancellationId, 0, load)
      expect(refundCalls).toBe(0)
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'review' })
    },
  )

  test('waits for Stripe to confirm the full refund and requires review if it fails', async () => {
    const { cancellationId, orderId, stopId, intent } = cancelledCheckout()
    intent.status = 'succeeded'
    intent.amount_received = intent.amount

    type Refund = Awaited<ReturnType<OrderRefundProvider['refund']>>
    const refunds: Refund[] = [{ id: 're_prior', currency: 'eur', amount: 100, status: 'succeeded', metadata: {} }]
    const requests: Array<{ amount: number, failed: string[] }> = []
    const provider: OrderRefundProvider = {
      intent: async () => intent,
      cancel: async () => { throw new Error('A captured intent needs a refund') },
      refunds: async () => refunds,
      refund: async (_intent, amount, cancellationUuid, failed) => {
        requests.push({ amount, failed })
        const refund: Refund = {
          id: `re_${requests.length}`, amount, currency: 'eur', status: 'pending', metadata: { tipamiCancellationId: cancellationUuid },
        }
        refunds.push(refund)
        return refund
      },
    }
    const load = async () => provider
    await reconcileOrderCancellation(cancellationId, 0, load)
    await reconcileOrderCancellation(cancellationId, 1, load)
    expect(requests).toEqual([{ amount: 1280, failed: [] }])
    assertDatabaseHas('jobs', { queue: 'delivery-refunds' })
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'pending' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'pending' })

    refunds[1]!.status = 'failed'
    refunds[1]!.failure_reason = 'insufficient_funds'
    await reconcileOrderCancellation(cancellationId, 2, load)
    assertDatabaseHas('delivery_cancellations', {
      id: cancellationId, payment_state: 'review', review_reason: 'provider_refused', review_detail: 'refund_failed: insufficient_funds',
    })
    const review = {
      paymentState: 'review', reviewReason: 'provider_refused', reviewDetail: 'refund_failed: insufficient_funds',
    }
    expect((await cancellationPayments()).find(check => check.id === cancellationId)).toMatchObject(review)
    expect(await cancellationPaymentForOrder(orderId)).toMatchObject(review)
    expect(requests).toHaveLength(1)
    expect(await retryDeliveryCancellationPayment(stopId)).toBe(true)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'pending', review_reason: null, review_detail: null })
    expect(await cancellationPaymentForOrder(orderId)).toMatchObject({ paymentState: 'pending', reviewReason: null, reviewDetail: null })
    await reconcileOrderCancellation(cancellationId, 0, load)
    expect(requests).toEqual([{ amount: 1280, failed: [] }, { amount: 1280, failed: ['re_1'] }])

    refunds[2]!.status = 'succeeded'
    await reconcileOrderCancellation(cancellationId, 1, load)
    await reconcileOrderCancellation(cancellationId, 1, load)
    expect(requests).toHaveLength(2)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'refunded' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'refunded', refund_amount: 1380 })
    expect(await retryDeliveryCancellationPayment(stopId)).toBe(false)
  })
})

describe('card checkout and the kitchen', () => {
  const buyer = { visitorToken: 'kitchenpaymentbuyer1234', userId: null }
  const originalStripe = config.payment.stripe

  afterEach(() => {
    config.payment.stripe = originalStripe
  })

  function stripeConfigured(enabled: boolean): void {
    config.payment.stripe = {
      ...originalStripe,
      secretKey: enabled ? 'sk_test_kitchencheckout' : '',
      publishableKey: enabled ? 'pk_test_kitchencheckout' : '',
    }
  }

  function pickup(price = 1190) {
    const [businessId] = database.seed('businesses', [factory.business({
      slug: 'card-kitchen', is_partner: 1, offers_pickup: 1,
    })])
    const [productId] = database.seed('products', [factory.product({ business_id: businessId, price })])
    return {
      businessId: businessId!,
      input: { businessSlug: 'card-kitchen', fulfilment: 'pickup' as const, lines: [{ productId: productId!, quantity: 1 }] },
    }
  }

  async function placePickup() {
    const { businessId, input } = pickup()
    const placed = await placeOrder({ ...input, ...buyer })
    if (!placed.ok)
      throw new Error(placed.reason)
    return { ...placed, businessId }
  }

  function checkoutProvider() {
    let intent: Awaited<ReturnType<CheckoutProvider['retrieve']>>
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_kitchencheckout',
      create: async (order) => {
        intent = {
          id: 'pi_kitchencheckout', livemode: false, amount: order.total_amount, amount_received: 0,
          currency: order.currency.toLowerCase(), metadata: { orderId: String(order.id), orderUuid: order.uuid },
          client_secret: 'kitchencheckout-test-secret', status: 'requires_payment_method',
        }
        return intent
      },
      retrieve: async () => intent,
    }
    return async () => provider
  }

  test('a checkout attempt follows its order through the Stripe intent to settlement', async () => {
    stripeConfigured(true)
    const { input } = pickup()
    const placementKey = crypto.randomUUID()
    const placed = await placeOrder({ ...input, ...buyer, placementKey })
    if (!placed.ok)
      throw new Error(placed.reason)
    const load = checkoutProvider()
    const read = () => readCheckoutAttempt(placementKey, buyer, load)

    expect(await read()).toMatchObject({ state: 'order_placed', receipt: { orderId: placed.orderId, trackingToken: placed.trackingToken }, failure: null })
    expect(await readCheckoutAttempt(placementKey, { visitorToken: 'someoneelsesbrowser12345', userId: null }, load)).toBeNull()

    expect(await preparePayment(placed.orderId, buyer, load)).toMatchObject({ configured: true })
    expect(await read()).toMatchObject({ state: 'payment_intent_created' })
    const intent = await (await load()).retrieve('pi_kitchencheckout')
    intent.status = 'requires_action'
    expect(await read()).toMatchObject({ state: 'awaiting_payment_action' })
    expect(await nativeOrderPayment(placed.orderId, buyer, load)).toMatchObject({ state: 'payment' })
    intent.status = 'processing'
    expect(await read()).toMatchObject({ state: 'payment_processing', receipt: { orderId: placed.orderId } })
    intent.status = 'succeeded'
    intent.amount_received = intent.amount
    expect(await read()).toMatchObject({ state: 'succeeded', receipt: { orderId: placed.orderId } })
    assertDatabaseHas('payments', { order_id: placed.orderId, transaction_id: intent.id, status: 'succeeded' })
  })

  test('a checkout attempt for an order cancelled before payment reads as cancelled', async () => {
    stripeConfigured(true)
    const { input } = pickup()
    const placementKey = crypto.randomUUID()
    const placed = await placeOrder({ ...input, ...buyer, placementKey })
    if (!placed.ok)
      throw new Error(placed.reason)
    await db.updateTable('orders').set({ status: 'CANCELLED' }).where('id', '=', placed.orderId).execute()
    expect(await readCheckoutAttempt(placementKey, buyer, checkoutProvider())).toMatchObject({ state: 'cancelled', receipt: { orderId: placed.orderId } })
  })

  test('keeps a card order waiting until Stripe confirms payment', async () => {
    stripeConfigured(true)
    const { orderId, businessId, pricing } = await placePickup()

    // Switching configuration after placement cannot release a ticket.
    stripeConfigured(false)
    expect((await boardFor('card-kitchen'))?.active).toMatchObject([{ id: orderId, awaitingPayment: true, canCancel: true }])
    expect((await boardFor('card-kitchen'))?.today).toEqual({ orders: 1, grossCents: 0, netCents: 0 })
    expect(await statementFor('business', businessId)).toMatchObject({ outstandingCents: 0, pendingCents: 1190 })
    expect(await recordPayout('business', businessId, 1)).toEqual({ ok: false, reason: 'limit' })
    expect(await advanceOrder(orderId, 'PROCESSING')).toMatchObject({ ok: false })

    const load = checkoutProvider()
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true })
    expect(await advanceOrder(orderId, 'PROCESSING')).toMatchObject({ ok: false })
    expect(await confirmPayment('pi_kitchencheckout', buyer, load)).toMatchObject({ ok: false })
    expect((await boardFor('card-kitchen'))?.active).toMatchObject([{ id: orderId, awaitingPayment: true }])

    const intent = await (await load()).retrieve('pi_kitchencheckout')
    expect(await nativeOrderPayment(orderId, buyer, load)).toMatchObject({ state: 'payment' })
    intent.status = 'succeeded'
    intent.amount_received = intent.amount
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, status: 'pending' })
    expect(await nativeOrderPayment(orderId, buyer, load)).toEqual({ state: 'complete' })
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, status: 'succeeded' })
    assertDatabaseCount('payments', 1)
    expect((await boardFor('card-kitchen'))?.active).toMatchObject([{ id: orderId, awaitingPayment: false }])
    expect((await boardFor('card-kitchen'))?.today.grossCents).toBe(pricing.totalCents)
    expect(await statementFor('business', businessId)).toMatchObject({ outstandingCents: 1190, pendingCents: 0 })
    expect(await advanceOrder(orderId, 'PROCESSING')).toEqual({ ok: true, status: 'PROCESSING' })
  })

  test('settled wallet-only checkout opens the kitchen and never opens Stripe', async () => {
    stripeConfigured(true)
    const { orderId, businessId, pricing, currency } = await placePickup()
    const order = await db.selectFrom('orders').where('id', '=', orderId).select('customer_id').executeTakeFirstOrThrow()
    database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: order.customer_id, currency, amount_cents: pricing.totalCents }])
    await db.updateTable('orders').set({ checkout_wallet_cents: pricing.totalCents }).where('id', '=', orderId).execute()
    expect(await reserveOrderWalletCredit(orderId, buyer, pricing.totalCents)).toBe(pricing.totalCents)

    expect(await nativeOrderPayment(orderId, buyer)).toEqual({ state: 'closed' })
    expect((await boardFor('card-kitchen'))?.active).toMatchObject([{ id: orderId, awaitingPayment: true }])
    expect(await advanceOrder(orderId, 'PROCESSING')).toMatchObject({ ok: false })

    expect(await captureOrderWalletCredit(orderId, pricing.totalCents)).toBe(true)
    expect(await nativeOrderPayment(orderId, buyer)).toEqual({ state: 'complete' })
    expect(await preparePayment(orderId, buyer, async () => { throw new Error('Stripe must not be reached') }))
      .toMatchObject({ configured: false, paid: true, amountCents: 0 })
    expect((await boardFor('card-kitchen'))?.active).toMatchObject([{ id: orderId, awaitingPayment: false }])
    expect(await statementFor('business', businessId)).toMatchObject({ outstandingCents: 1190, pendingCents: 0 })
    expect(await advanceOrder(orderId, 'PROCESSING')).toEqual({ ok: true, status: 'PROCESSING' })
    assertDatabaseCount('payments', 0)
  })

  test('a verified Stripe event releases the ticket after the buyer leaves checkout', async () => {
    stripeConfigured(true)
    const { orderId } = await placePickup()
    const load = checkoutProvider()
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true })
    const intent = await (await load()).retrieve('pi_kitchencheckout')
    const secret = 'whsec_kitchencheckout'
    const oldSecret = process.env.STRIPE_ORDER_WEBHOOK_SECRET
    process.env.STRIPE_ORDER_WEBHOOK_SECRET = secret
    try {
      const { stripe } = await import('@stacksjs/payments')
      const payload = JSON.stringify({
        id: 'evt_kitchencheckout', type: 'payment_intent.succeeded', livemode: false,
        data: { object: { ...intent, status: 'succeeded', amount_received: intent.amount } },
      })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret })
      const deliver = () => receiveOrderPaymentWebhook(new Request('https://tipami.example.invalid/api/payment/order-webhook', {
        method: 'POST', body: payload, headers: { 'stripe-signature': signature },
      }), (id, metadata) => settleOrderPaymentEvent(id, metadata, load))

      expect((await deliver()).status).toBe(200)
      expect(await advanceOrder(orderId, 'PROCESSING')).toMatchObject({ ok: false })
      intent.status = 'succeeded'
      intent.amount_received = intent.amount
      expect((await deliver()).status).toBe(200)
      expect((await deliver()).status).toBe(200)
      expect((await boardFor('card-kitchen'))?.active).toMatchObject([{ id: orderId, awaitingPayment: false }])
      expect(await advanceOrder(orderId, 'PROCESSING')).toEqual({ ok: true, status: 'PROCESSING' })
    }
    finally {
      if (oldSecret === undefined)
        delete process.env.STRIPE_ORDER_WEBHOOK_SECRET
      else
        process.env.STRIPE_ORDER_WEBHOOK_SECRET = oldSecret
    }
  })

  test('still lets the kitchen start a demo order placed without Stripe', async () => {
    stripeConfigured(false)
    const { orderId } = await placePickup()

    stripeConfigured(true)
    expect((await boardFor('card-kitchen'))?.active).toMatchObject([{ id: orderId, awaitingPayment: false }])
    expect(await advanceOrder(orderId, 'PROCESSING')).toEqual({ ok: true, status: 'PROCESSING' })
  })

  test('keeps demo seeding independent of the Stripe configuration', async () => {
    stripeConfigured(true)
    const { input } = pickup()
    const placed = await placeDemoOrder({ ...input, ...buyer }, new Date())
    if (!placed.ok)
      throw new Error(placed.reason)
    expect(await advanceOrder(placed.orderId, 'PROCESSING')).toEqual({ ok: true, status: 'PROCESSING' })
  })

  test('asks for a buyer session before placing an order that needs card payment', async () => {
    stripeConfigured(true)
    const { input } = pickup()
    expect(await placeOrder(input)).toMatchObject({ ok: false, reason: expect.stringContaining('guest session') })
    assertDatabaseCount('orders', 0)
  })

  test('refuses a total that Stripe cannot charge before creating an order', async () => {
    stripeConfigured(true)
    const { input } = pickup(20)
    expect(await previewOrder(input)).toMatchObject({ ok: false, reason: expect.stringContaining('50 cents') })
    expect(await placeOrder({ ...input, ...buyer })).toMatchObject({ ok: false, reason: expect.stringContaining('50 cents') })
    assertDatabaseCount('orders', 0)
  })
})

describe('Stripe destination checkout', () => {
  const destination = 'acct_connectedmerchant'
  const buyer = { visitorToken: 'connectedpaybrowser123', userId: null }
  const chargeId = 'ch_connected123'
  const transferId = 'tr_connected123'
  const feeId = 'fee_connected123'
  const webhookSecret = 'whsec_testordersigningfixture'
  const originalConfig = config.payment.stripe
  const oldConnect = process.env.TIPAMI_STRIPE_CONNECT_ENABLED
  const oldWebhookSecret = process.env.STRIPE_ORDER_WEBHOOK_SECRET

  beforeEach(() => {
    config.payment.stripe = { ...originalConfig, secretKey: 'sk_test_orderfixture', publishableKey: 'pk_test_orderfixture' }
    process.env.TIPAMI_STRIPE_CONNECT_ENABLED = 'true'
    process.env.STRIPE_ORDER_WEBHOOK_SECRET = webhookSecret
  })

  afterEach(() => {
    config.payment.stripe = originalConfig
    if (oldConnect === undefined)
      delete process.env.TIPAMI_STRIPE_CONNECT_ENABLED
    else
      process.env.TIPAMI_STRIPE_CONNECT_ENABLED = oldConnect
    if (oldWebhookSecret === undefined)
      delete process.env.STRIPE_ORDER_WEBHOOK_SECRET
    else
      process.env.STRIPE_ORDER_WEBHOOK_SECRET = oldWebhookSecret
  })

  test('a split group funds one verified merchant transfer, then reverses it and refunds both diners', async () => {
    const [marketId] = database.seed('markets', [factory.market({ slug: 'los-angeles', country_code: 'US', currency: 'usd' })])
    const [businessId] = database.seed('businesses', [factory.business({
      uuid: crypto.randomUUID(), market_id: marketId, slug: 'group-shop', is_partner: 1, offers_pickup: 1,
    })])
    const [association] = database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(), business_id: businessId, country: 'US', stripe_account_id: destination,
    }])
    const [productId] = database.seed('products', [factory.product({ business_id: businessId, price: 800 })])
    if (!association || !businessId)
      throw new Error('Missing merchant association')
    const guest = { visitorToken: 'guestconnectedpaybrowser123', userId: null }
    const group = await startGroupOrder(buyer, { businessSlug: 'group-shop', name: 'Sam' })
    if (!group.ok)
      throw new Error(group.reason)
    const { code } = group.data
    for (const [actor, name, quantity] of [[buyer, 'Sam', 1], [guest, 'Alex', 2]] as const)
      expect((await putGroupLines(code, actor, { name, lines: [{ productId, quantity }] })).ok).toBe(true)
    const split = await enableGroupSplitPay(code, buyer, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    expect(JSON.stringify(await myGroupCheckout(code, buyer))).not.toContain(destination)
    const ready = async (business: number, link: number, account: string) =>
      business === businessId && link === association && account === destination
    const intents = new Map<string, VerifiedGroupPaymentIntent>()
    const verify = async (id: string) => intents.get(id) ?? null
    for (const share of split.summary.shares) {
      const actor = share.memberName === 'Sam' ? buyer : guest
      const provider: GroupCardProvider = async request => {
        const id = 'pi_group' + share.id
        const intent = { id, livemode: false, amount: request.amount, currency: request.currency, metadata: request.metadata }
        intents.set(id, { ...intent, status: 'succeeded', amountReceived: request.amount })
        return { ...intent, status: 'requires_payment_method', amountReceived: 0, clientSecret: 'private' }
      }
      expect((await prepareGroupCard(code, share.uuid, actor, provider, 'resume', async () => false)).ok).toBe(false)
      const card = await prepareGroupCard(code, share.uuid, actor, provider, 'resume', ready)
      if (!card.ok || card.state !== 'ready')
        throw new Error('A ready merchant should accept a diner card')
      expect((await markGroupSharePaid(code, share.uuid, card.intentId, actor, verify)).ok).toBe(true)
    }
    expect((await placePaidGroupOrder(code, buyer, verify, async () => false)).ok).toBe(false)
    const replace = database.connection().query('UPDATE business_connect_accounts SET stripe_account_id = ? WHERE id = ?')
    replace.run('acct_different', association)
    expect((await placePaidGroupOrder(code, buyer, verify, async () => true)).ok).toBe(false)
    replace.run(destination, association)
    const placed = await placePaidGroupOrder(code, buyer, verify, ready)
    if (!placed.ok)
      throw new Error(placed.reason)
    const { orderId } = placed
    expect(await placePaidGroupOrder(code, buyer, verify, ready)).toMatchObject({ orderId, replayed: true })
    const plan = await orderConnectPayment(orderId)
    if (!plan?.uuid)
      throw new Error('Missing group transfer')
    expect(plan.cash_cents).toBe(split.summary.totalCents)
    expect(plan.wallet_credit_cents).toBe(0)
    assertDatabaseHas('jobs', { queue: 'merchant-transfers' })
    expect(await pendingWalletTransfers()).toMatchObject([{ orderId, merchantCents: plan.merchant_cents }])
    const ticket = async () => (await boardFor('group-shop'))?.active.find(row => row.id === orderId)
    expect(await ticket()).toMatchObject({ awaitingPayment: true, awaitingSettlement: true })
    expect((await advanceOrder(orderId, 'PROCESSING')).ok).toBe(false)
    expect(await recheckDestinationSettlement(orderId)).toBeNull()
    const transfers: WalletTransfer[] = []
    const reversals: WalletReversal[] = []
    const cents = plan.merchant_cents
    expect(cents).toBe(2400)
    const merchant: WalletTransferProvider & WalletReversalProvider = {
      destinationReady: ready,
      funding: async () => ({ currency: 'usd', cents, fxQuote: null, fxExpiresAt: null }),
      available: async () => 5000,
      list: async () => ({ data: transfers, has_more: false }),
      create: async (account, reference, uuid, funding) => {
        transfers.push({
          id: transferId, livemode: false, destination: account, destination_payment: 'py_group',
          amount: funding.cents, amount_reversed: 0, reversed: false, currency: funding.currency,
          transfer_group: reference, metadata: { tipamiConnectOrder: uuid }, source_transaction: null, source_type: 'card',
        })
        throw new Error('The transfer response was lost')
      },
      recipientPayment: async () => ({ id: 'py_group', livemode: false, paid: true, amount: cents, currency: 'usd',
        source_transfer: transferId, balance_transaction: { source: 'py_group', currency: 'usd', net: cents } }),
      reversals: async () => ({ data: reversals, has_more: false }),
      reverse: async (id, amount, reference) => {
        transfers[0]!.reversed = true
        transfers[0]!.amount_reversed = amount
        reversals.push({ id: 'trr_group', amount, currency: 'usd', source_refund: null, transfer: id,
          destination_payment_refund: 'pyr_group', metadata: { tipamiCancellationId: reference },
          balance_transaction: { source: id, currency: 'usd', amount, net: amount } })
      },
      recipientRefund: async (account, id) => ({ id, amount: cents, currency: 'usd', charge: 'py_group', status: 'succeeded',
        balance_transaction: { source: id, currency: 'usd', net: -cents } }),
    }
    const pay = () => reconcileWalletTransfer(orderId, async () => merchant)
    const cardId = [...intents.keys()][0]!
    const link = database.connection().query('UPDATE payments SET reference_number = ? WHERE transaction_id = ?')
    link.run('other', cardId)
    expect(await pay()).toBe('review')
    expect(transfers).toHaveLength(0)
    link.run(intents.get(cardId)!.metadata!.groupShareUuid!, cardId)
    const checkBalance = (changes: Partial<WalletTransferProvider>) =>
      reconcileSandboxTransfer(orderId, async () => ({ ...merchant, ...changes }))
    expect(await checkBalance({ funding: async () => null })).toEqual({
      state: 'awaiting_balance', reason: 'no_funding_candidate',
    })
    expect(await checkBalance({ available: async () => 0 })).toEqual({
      state: 'awaiting_balance', reason: 'available_below_required',
    })
    expect(await checkBalance({
      create: async () => { throw Object.assign(new Error('Sensitive provider detail'), { code: 'balance_insufficient' }) },
    })).toEqual({ state: 'awaiting_balance', reason: 'stripe_balance_insufficient' })
    expect(transfers).toHaveLength(0)
    expect(await checkBalance({})).toEqual({ state: 'awaiting_confirmation', reason: undefined })
    expect(await checkBalance({})).toEqual({ state: 'settled', reason: undefined })
    expect(await pay()).toBe('settled')
    expect(await ticket()).toMatchObject({ awaitingPayment: false, awaitingSettlement: false })
    expect(transfers).toMatchObject([{ destination, amount: cents, transfer_group: 'tipami.group.' + plan.uuid }])
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', amount_cents: -cents, external_reference: transferId })
    expect(await pendingWalletTransfers()).toEqual([])
    expect((await marketplaceOverview()).wallet).toBe(0)
    expect((await advanceOrder(orderId, 'CANCELLED')).ok).toBe(true)
    const cancellation = await db.selectFrom('delivery_cancellations').where('order_id', '=', orderId).selectAll().executeTakeFirstOrThrow()
    const returned = new Map<string, Awaited<ReturnType<OrderRefundProvider['refund']>>>()
    const cards: OrderRefundProvider = {
      intent: async id => {
        const card = intents.get(id)!
        return { ...card, status: 'succeeded', metadata: card.metadata!, amount_received: card.amount, transfer_data: null,
          latest_charge: null, application_fee_amount: null }
      },
      cancel: async () => { throw new Error('Already paid') },
      refunds: async id => returned.has(id) ? [returned.get(id)!] : [],
      refund: async (intent, amount, reference) => {
        expect(returned.has(intent.id)).toBe(false)
        const refund = { id: 're_' + intent.id, payment_intent: intent.id, currency: intent.currency,
          amount, status: 'succeeded', metadata: { tipamiCancellationId: reference } }
        returned.set(intent.id, refund)
        return refund
      },
    }
    for (const attempt of [0, 1, 2])
      await reconcileOrderCancellation(cancellation.id, attempt, async () => cards, async () => merchant)
    expect(reversals).toMatchObject([{ amount: cents, transfer: transferId }])
    expect([...returned.values()].map(r => r.amount)).toEqual(split.summary.shares.map(s => s.amountCents))
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', amount_cents: cents, external_reference: transferId })
  })

  async function connectedOrder(currency: 'usd' | 'eur', checkPlacement = false) {
    const inclusive = currency === 'eur'
    const [marketId] = database.seed('markets', [factory.market({
      slug: inclusive ? 'nordrhein-westfalen' : 'los-angeles',
      country_code: inclusive ? 'DE' : 'US', tax_mode: inclusive ? 'inclusive' : 'exclusive',
      currency, default_tax_rate: inclusive ? 19 : 10,
    })])
    const [businessId] = database.seed('businesses', [factory.business({
      uuid: crypto.randomUUID(), market_id: marketId, slug: 'linked-merchant', is_partner: 1, offers_pickup: 1, offers_delivery: 1,
    })])
    const [associationId] = database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(), business_id: businessId, country: inclusive ? 'DE' : 'US', stripe_account_id: destination,
    }])
    const [productId] = database.seed('products', [factory.product({ business_id: businessId, price: 1190 })])
    let deliveryAddressId: number | undefined
    if (!inclusive) {
      const [customerId] = database.seed('customers', [{
        name: 'Guest', email: `visitor-${buyer.visitorToken}@demo.tipami.invalid`, avatar: '',
      }])
      const [savedAddress] = database.seed('addresses', [{
        customer_id: customerId, line: '1 Example St', city: 'Santa Monica', postal_code: '90401',
        latitude: 34.0195, longitude: -118.4912, verified_market: 'los-angeles',
      }])
      deliveryAddressId = savedAddress
    }
    const input = {
      ...buyer, businessSlug: 'linked-merchant', fulfilment: inclusive ? 'pickup' as const : 'delivery' as const,
      deliveryAddressId, tipCents: inclusive ? 0 : 200, lines: [{ productId: productId!, quantity: 1 }],
      placementKey: checkPlacement ? crypto.randomUUID() : undefined,
    }
    if (checkPlacement) {
      const [customerId] = database.seed('customers', [{
        name: 'Guest', email: `visitor-${buyer.visitorToken}@demo.tipami.invalid`, avatar: '',
      }])
      database.seed('store_credits', [{
        uuid: crypto.randomUUID(), customer_id: customerId, currency, amount_cents: 100,
      }])
      const preview = await previewOrder(input)
      if (!preview.ok)
        throw new Error(preview.reason)
      expect(preview.pricing).toMatchObject({ walletCreditAvailableCents: 100, walletCreditUsableCents: 100 })
      expect(await previewOrder({ ...input, walletCreditCents: 100 }))
        .toMatchObject({ ok: true, pricing: { walletCreditAppliedCents: 100 } })
      expect(await placeOrder({
        ...input, walletCreditCents: 100, expectedTotalCents: preview.pricing.totalCents,
      }, undefined, async () => false))
        .toMatchObject({ ok: false, code: 'destination_payment_unavailable' })
      expect(await placeOrder(input, undefined, async () => false)).toMatchObject({
        ok: false, code: 'destination_payment_unavailable',
      })
      if (!associationId)
        throw new Error('Missing destination association')
      const replaceDestination = database.connection().query('UPDATE business_connect_accounts SET stripe_account_id = ? WHERE id = ?')
      expect(await placeOrder(input, undefined, async () => {
        replaceDestination.run('acct_othermerchant', associationId)
        return true
      })).toMatchObject({ ok: false, code: 'destination_payment_unavailable' })
      replaceDestination.run(destination, associationId)
      assertDatabaseCount('orders', 0)
      assertDatabaseCount('order_idempotency', 0)
      assertDatabaseCount('ledger_entries', 0)
    }
    const placed = await placeOrder(input, undefined, async () => true)
    if (!placed.ok)
      throw new Error(placed.reason)

    const { orderId, pricing } = placed
    if (checkPlacement) {
      expect(await placeOrder(input, undefined, async () => false)).toMatchObject({ ok: true, orderId, replayed: true })
      assertDatabaseCount('orders', 1)
    }
    assertDatabaseHas('order_connect_payments', {
      order_id: orderId, cash_cents: pricing.totalCents, wallet_credit_cents: 0,
    })
    const plan = await orderConnectPayment(orderId)
    expect(plan).toMatchObject({
      business_connect_account_id: associationId,
      stripe_account_id: destination,
      total_cents: pricing.totalCents,
      cash_cents: pricing.totalCents,
      wallet_credit_cents: 0,
      // The tax-inclusive item retains 1000 cents. The service fee carries its own 19 cents of VAT.
      merchant_cents: inclusive ? 1000 : 1190,
      platform_cents: inclusive ? 100 : pricing.serviceFeeCents,
      tax_cents: inclusive ? 209 : 161,
      courier_cents: inclusive ? 0 : 499,
      currency,
    })
    const { uuid } = database.connection().query<{ uuid: string }, [number]>('SELECT uuid FROM orders WHERE id = ?').get(orderId)!
    const amount = pricing.totalCents
    const applicationFee = plan!.tax_cents + plan!.platform_cents + plan!.courier_cents
    const intent: Awaited<ReturnType<CheckoutProvider['retrieve']>> = {
      id: 'pi_connected123', livemode: false, amount, amount_received: 0, currency,
      metadata: { orderId: String(orderId), orderUuid: uuid, tipamiConnectOrder: plan!.uuid! },
      transfer_data: { destination },
      application_fee_amount: applicationFee,
      status: 'requires_payment_method', client_secret: 'connected-fixture',
    }
    const funds: Awaited<ReturnType<ReadConnectFunds>> = {
      charge: {
        id: chargeId, livemode: false, payment_intent: intent.id, currency,
        amount, amount_captured: amount, amount_refunded: 0, paid: true, captured: true,
        transfer_data: { destination, amount: null }, transfer: transferId,
        application_fee: feeId, application_fee_amount: applicationFee,
      },
      transfer: {
        id: transferId, livemode: false, destination, source_transaction: chargeId, currency, amount,
        reversed: false, amount_reversed: 0,
      },
      fee: {
        id: feeId, livemode: false, account: destination, currency, amount: applicationFee,
        refunded: false, amount_refunded: 0, originating_transaction: chargeId, charge: 'ch_destination123',
      },
    }
    return { orderId, businessId: businessId!, intent, funds, plan: plan!, input }
  }

  test('leaves checkout retryable during onboarding or a destination change and preserves an existing receipt', async () => {
    await connectedOrder('eur', true)
  })

  for (const currency of ['usd', 'eur'] as const) {
    test(`places a ${currency.toUpperCase()} Connect order with wallet credit through checkout`, async () => {
      const { orderId, plan, input } = await connectedOrder(currency)
      const customer = await db.selectFrom('orders').where('id', '=', orderId).select('customer_id').executeTakeFirstOrThrow()
      const credit = currency === 'usd' ? plan.total_cents : 240
      database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: customer.customer_id, currency, amount_cents: credit }])
      const request = { ...input, placementKey: crypto.randomUUID(), expectedTotalCents: plan.total_cents, walletCreditCents: credit }
      expect(await previewOrder(request)).toMatchObject({ ok: true, pricing: {
        walletCreditUsableCents: credit, cashDueCents: plan.total_cents - credit,
      } })
      const placed = await placeOrder(request, undefined, async () => true)
      if (!placed.ok)
        throw new Error(placed.reason)
      expect(await orderConnectPayment(placed.orderId)).toMatchObject({
        cash_cents: plan.total_cents - credit, wallet_credit_cents: credit, merchant_cents: plan.merchant_cents,
        transfer_state: currency === 'usd' ? 'awaiting_confirmation' : null,
      })
      expect(await db.selectFrom('order_wallet_allocations').where('order_id', '=', placed.orderId)
        .select(['captured_at', 'amount_cents']).executeTakeFirst()).toMatchObject({
        amount_cents: credit, captured_at: currency === 'usd' ? expect.any(Number) : null,
      })
      expect(await placeOrder(request, undefined, async () => { throw new Error('The saved receipt should replay') }))
        .toMatchObject({ orderId: placed.orderId, replayed: true })
      expect(database.connection().query("SELECT count(*) AS count FROM jobs WHERE queue = 'merchant-transfers'").get())
        .toEqual({ count: currency === 'usd' ? 1 : 0 })
    })
  }

  test('honors old cash-only allocations and rejects a conflicting tender before opening Stripe', async () => {
    const { orderId, intent } = await connectedOrder('usd')
    const changeTender = database.connection().query(
      'UPDATE order_connect_payments SET cash_cents = ?, wallet_credit_cents = ? WHERE order_id = ?',
    )
    let opened = 0
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_orderfixture',
      destinationReady: async () => true,
      create: async () => {
        opened += 1
        return intent
      },
      retrieve: async () => intent,
    }

    changeTender.run(intent.amount - 100, 100, orderId)
    expect(await preparePayment(orderId, buyer, async () => provider)).toMatchObject({ configured: false })
    expect(opened).toBe(0)

    changeTender.run(null, null, orderId)
    expect(await preparePayment(orderId, buyer, async () => provider)).toMatchObject({
      configured: true, amountCents: intent.amount,
    })
    expect(opened).toBe(1)
  })

  async function connectedWalletOrder(currency: 'usd' | 'eur', fullyCovered: boolean, partialCredit = 100) {
    const placed = await connectedOrder(currency)
    const { orderId, plan, intent } = placed
    const order = await db.selectFrom('orders').where('id', '=', orderId).select('customer_id').executeTakeFirstOrThrow()
    const credit = fullyCovered ? plan.total_cents : partialCredit
    const cash = plan.total_cents - credit
    database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: order.customer_id, currency, amount_cents: credit }])
    await db.updateTable('orders').set({ checkout_wallet_cents: credit }).where('id', '=', orderId).execute()
    await db.updateTable('order_connect_payments').set({ cash_cents: cash, wallet_credit_cents: credit }).where('id', '=', plan.id).execute()
    expect(await reserveOrderWalletCredit(orderId, buyer, credit)).toBe(credit)
    const group = walletTransferGroup(plan.uuid)
    return { ...placed, credit, cash, group, intent: { ...intent, amount: cash,
      transfer_data: null, application_fee_amount: null, transfer_group: group } }
  }

  test('queues the merchant transfer only after a mixed wallet payment captures both tenders', async () => {
    const { orderId, intent, cash } = await connectedWalletOrder('eur', false)
    let received: Awaited<ReturnType<CheckoutProvider['retrieve']>> = intent
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_orderfixture',
      destinationReady: async () => true,
      create: async () => received,
      retrieve: async () => received,
    }
    expect(await preparePayment(orderId, buyer, async () => provider)).toMatchObject({ configured: true, amountCents: cash })
    // The only job waiting is the one that closes this checkout if nobody pays.
    const queues = () => database.connection().query('SELECT queue FROM jobs ORDER BY id').all()
    expect(queues()).toEqual([{ queue: 'delivery-refunds' }])
    received = { ...intent, status: 'succeeded', amount_received: cash }
    expect(await nativeOrderPayment(orderId, buyer, async () => provider)).toEqual({ state: 'complete' })
    expect(await nativeOrderPayment(orderId, buyer, async () => provider)).toEqual({ state: 'complete' })
    assertDatabaseHas('payments', { order_id: orderId, amount: cash, status: 'succeeded' })
    assertDatabaseHas('order_connect_payments', { order_id: orderId, transfer_state: 'awaiting_confirmation', stripe_transfer_id: null })
    expect(queues()).toEqual([{ queue: 'delivery-refunds' }, { queue: 'merchant-transfers' }])
  })

  test('cancellation retires an unsent transfer even while a worker is checking funding', async () => {
    const { orderId, credit } = await connectedWalletOrder('eur', true)
    expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
    let checks = 0
    const provider: WalletTransferProvider = {
      destinationReady: async () => true,
      list: async () => ({ data: [], has_more: false }),
      funding: async () => {
        if (++checks === 2)
          await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
        return null
      },
      available: async () => 0,
      create: async () => { throw new Error('Unexpected transfer') },
      recipientPayment: async () => { throw new Error('No recipient payment') },
    }
    expect(await reconcileWalletTransfer(orderId, async () => provider)).toBe('awaiting_balance')
    expect(await reconcileWalletTransfer(orderId, async () => provider)).toBeNull()
    expect(await reconcileWalletTransfer(orderId, async () => { throw new Error('Unexpected provider lookup') })).toBeNull()
    expect(await orderConnectPayment(orderId)).toMatchObject({
      transfer_started_at: null, stripe_transfer_id: null, transfer_state: null,
      transfer_review_reason: null, transfer_review_detail: null,
    })
  })

  test('cancellation retires an unsent transfer already in review without touching started attempts', async () => {
    const { orderId, credit } = await connectedWalletOrder('eur', true)
    expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
    expect(await reconcileWalletTransfer(orderId, async () => null)).toBe('review')
    expect(await orderConnectPayment(orderId)).toMatchObject({
      transfer_started_at: null, stripe_transfer_id: null, transfer_state: 'review', transfer_review_reason: 'provider_unavailable',
    })

    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
    expect(cancellation.payment_state).toBe('none')
    expect(await orderConnectPayment(orderId)).toMatchObject({
      transfer_started_at: null, stripe_transfer_id: null, transfer_state: null,
      transfer_review_reason: null, transfer_review_detail: null,
    })
  })

  test('a permanent list error on a started attempt keeps its replay safety window instead of marking create refused', async () => {
    const { orderId, credit } = await connectedWalletOrder('usd', true)
    expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
    const now = 1_790_000_000
    const attempts: number[] = []
    let listFails = false
    const provider: WalletTransferProvider = {
      destinationReady: async () => true,
      funding: async (_account, currency, cents) => ({ currency: currency as 'usd', cents, fxQuote: null, fxExpiresAt: null }),
      available: async () => 3000,
      list: async () => {
        if (listFails)
          throw Object.assign(new Error('Permission missing on transfer list'), { type: 'StripePermissionError', statusCode: 403, code: 'secret_key_required' })
        return { data: [], has_more: false }
      },
      create: async (_account, _group, _order, _funding, attempt) => {
        attempts.push(attempt)
        throw new Error('The connection closed before Stripe answered')
      },
      recipientPayment: async () => { throw new Error('No recipient payment') },
    }
    const error = spyOn(log, 'error').mockImplementation(async () => {})
    const warn = spyOn(log, 'warn').mockImplementation(async () => {})
    try {
      // Attempt 0 commits transfer_started_at and loses the create response.
      expect(await reconcileWalletTransfer(orderId, async () => provider, () => now)).toBe('awaiting_confirmation')
      expect(attempts).toEqual([0])

      // A later list call fails permanently: must NOT record provider_refused because create was never refused.
      listFails = true
      expect(await reconcileWalletTransfer(orderId, async () => provider, () => now + 60)).toBe('review')
      expect(await orderConnectPayment(orderId)).toMatchObject({
        transfer_attempt: 0,
        transfer_started_at: now,
        transfer_state: 'review',
        transfer_review_reason: 'records_mismatch',
      })
      expect(String((await orderConnectPayment(orderId))?.transfer_review_detail)).toContain('Permission missing on transfer list')

      // Operator recheck queues a 'lapsed' renewal, not 'refused', so after 20 minutes attempt 0 is NOT discarded.
      listFails = false
      expect(await recheckWalletTransfer(orderId)).toBe(true)
      const [queuedJob] = database.connection().query("SELECT payload FROM jobs WHERE queue = 'merchant-transfers' ORDER BY id DESC LIMIT 1").all() as Array<{ payload: string }>
      expect(JSON.parse(queuedJob!.payload).payload).toMatchObject({ orderId, attempt: 0, renew: 'lapsed' })
      expect(await reconcileWalletTransfer(orderId, async () => provider, () => now + 20 * 60, 'lapsed')).toBe('awaiting_confirmation')
      expect(attempts).toEqual([0, 0])
      expect(await orderConnectPayment(orderId)).toMatchObject({ transfer_attempt: 0, transfer_started_at: now })
    }
    finally {
      error.mockRestore()
      warn.mockRestore()
    }
  })

  test('a balance drop before dispatch leaves cancellation clear and allows a fresh FX quote', async () => {
    const { orderId, credit } = await connectedWalletOrder('eur', true)
    expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
    const now = 1_790_000_000
    let available = 1069
    let quotes = 0
    const sent: string[] = []
    const provider: WalletTransferProvider = {
      destinationReady: async () => true,
      list: async () => ({ data: [], has_more: false }),
      funding: async () => ({ currency: 'usd', cents: 1070, fxQuote: `fxq_test${++quotes}`, fxExpiresAt: now + quotes * 300 }),
      available: async () => available,
      create: async (_account, _group, _order, funding) => {
        sent.push(String(funding.fxQuote))
        throw Object.assign(new Error('Declined at Stripe'), { code: 'balance_insufficient' })
      },
      recipientPayment: async () => { throw new Error('No recipient payment') },
    }
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now)).toBe('awaiting_balance')
    const unsent = await orderConnectPayment(orderId)
    expect(unsent).toMatchObject({ transfer_started_at: null, transfer_fx_quote_id: null })
    expect(await reconcileWalletCancellation(unsent!, 'cancel', async () => null)).toEqual({ state: 'none' })
    expect(sent).toEqual([])

    available = 1070
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now + 320)).toBe('awaiting_balance')
    expect(sent).toEqual(['fxq_test2'])
    expect(await orderConnectPayment(orderId)).toMatchObject({ transfer_started_at: now + 320, transfer_fx_quote_id: 'fxq_test2' })
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now + 330)).toBe('awaiting_balance')
    expect(sent).toEqual(['fxq_test2', 'fxq_test2'])
    expect(quotes).toBe(2)

    // The quote ran out with nothing sent. The schedule leaves that to a person, who can start over with a new one.
    const attempts: number[] = []
    provider.create = async (_account, _group, _order, _funding, attempt) => {
      attempts.push(attempt)
      throw new Error('The connection closed')
    }
    const later = now + 600 + 15 * 60
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => later)).toBe('review')
    expect(attempts).toEqual([])
    expect(await recheckWalletTransfer(orderId)).toBe(true)
    provider.funding = async () => ({ currency: 'usd', cents: 1070, fxQuote: 'fxq_test3', fxExpiresAt: later + 300 })
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => later, 'lapsed')).toBe('awaiting_confirmation')
    expect(attempts).toEqual([1])
    expect(await orderConnectPayment(orderId)).toMatchObject({ transfer_attempt: 1, transfer_fx_quote_id: 'fxq_test3', transfer_started_at: later })
  })

  test('recovers a lost EUR transfer response and posts exactly one verified merchant payout', async () => {
    const { orderId, plan, credit, group } = await connectedWalletOrder('eur', true)
    expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
    const now = 1_790_000_000
    const sourceCents = 1070
    const paymentId = 'py_wallet123'
    const transfers: WalletTransfer[] = []
    let creates = 0
    let funded = false
    let recipientCurrency = 'usd'
    const provider: WalletTransferProvider = {
      destinationReady: async () => true,
      funding: async () => funded ? { currency: 'usd', cents: sourceCents, fxQuote: 'fxq_wallet123', fxExpiresAt: now + 300 } : null,
      available: async () => 3000,
      list: async () => ({ data: transfers, has_more: false }),
      create: async (account, transferGroup, order, funding) => {
        creates++
        expect(funding).toMatchObject({ currency: 'usd', cents: sourceCents })
        expect(await orderConnectPayment(orderId)).toMatchObject({ transfer_started_at: now, transfer_fx_quote_id: 'fxq_wallet123' })
        transfers.push({ id: transferId, livemode: false, destination: account, destination_payment: paymentId,
          amount: funding.cents, amount_reversed: 0, reversed: false, currency: funding.currency, transfer_group: transferGroup,
          metadata: { tipamiConnectOrder: order }, source_transaction: null, source_type: 'card' })
        throw new Error('The HTTP response was lost after Stripe created the transfer')
      },
      recipientPayment: async () => ({ id: paymentId, livemode: false, paid: true, amount: sourceCents, currency: 'usd',
        source_transfer: transferId, balance_transaction: { source: paymentId, currency: recipientCurrency, net: plan.merchant_cents } }),
    }

    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now - 1)).toBe('awaiting_balance')
    expect(await orderConnectPayment(orderId)).toMatchObject({ transfer_started_at: null, stripe_transfer_id: null })
    expect(creates).toBe(0)
    funded = true
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now)).toBe('awaiting_confirmation')
    expect(transfers[0]?.transfer_group).toBe(group)
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now + 400)).toBe('review')
    assertDatabaseHas('order_connect_payments', {
      order_id: orderId, stripe_transfer_id: null, transfer_state: 'review', transfer_review_reason: 'records_mismatch', transfer_review_detail: null,
    })
    expect((await pendingWalletTransfers()).find(transfer => transfer.orderId === orderId)).toMatchObject({ state: 'review', reviewReason: 'records_mismatch', reviewDetail: null })

    recipientCurrency = 'eur'
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now + 500)).toBe('settled')
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now + 500)).toBe('settled')
    expect(creates).toBe(1)
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', amount_cents: -plan.merchant_cents, currency: 'eur', external_reference: transferId })
    expect(database.connection().query("SELECT count(*) AS count FROM ledger_entries WHERE kind = 'payout'").get()).toEqual({ count: 1 })
  })

  test('sends a transfer Stripe refused outright to review at once, with the reason logged', async () => {
    const { orderId, credit } = await connectedWalletOrder('usd', true)
    expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
    const now = 1_790_000_000
    const refused = Object.assign(new Error('The provided key does not have the required permissions for this endpoint.'), {
      type: 'StripePermissionError', statusCode: 403, code: 'secret_key_required',
    })
    const outage = Object.assign(new Error('Stripe is temporarily unavailable'), { type: 'StripeAPIError', statusCode: 503 })
    let failure: Error = outage
    const provider: WalletTransferProvider = {
      destinationReady: async () => true,
      funding: async (_account, currency, cents) => ({ currency: currency as 'usd', cents, fxQuote: null, fxExpiresAt: null }),
      available: async () => 3000,
      list: async () => ({ data: [], has_more: false }),
      create: async () => { throw failure },
      recipientPayment: async () => { throw new Error('There is no recipient payment') },
    }
    const error = spyOn(log, 'error').mockImplementation(async () => {})
    const warn = spyOn(log, 'warn').mockImplementation(async () => {})
    try {
      expect(await reconcileWalletTransfer(orderId, async () => provider, () => now)).toBe('awaiting_confirmation')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[1]).toMatchObject({ orderId, permanent: false, statusCode: 503 })
      // A transient failure keeps Stripe's words for a review that may follow, without a reason yet.
      expect(await orderConnectPayment(orderId)).toMatchObject({ transfer_review_reason: null })
      expect(String((await orderConnectPayment(orderId))?.transfer_review_detail)).toContain('temporarily unavailable')

      failure = refused
      expect(await reconcileWalletTransfer(orderId, async () => provider, () => now + 60)).toBe('review')
      assertDatabaseHas('order_connect_payments', { order_id: orderId, stripe_transfer_id: null, transfer_state: 'review', transfer_review_reason: 'provider_refused' })
      const queued = (await pendingWalletTransfers()).find(transfer => transfer.orderId === orderId)
      expect(queued).toMatchObject({ state: 'review', reviewReason: 'provider_refused' })
      expect(queued?.reviewDetail).toStartWith('secret_key_required: ')
      expect(queued?.reviewDetail).toContain('required permissions')

      // An operator's recheck clears the reason: it belongs to the review it explained.
      expect(await recheckWalletTransfer(orderId)).toBe(true)
      assertDatabaseHas('order_connect_payments', { order_id: orderId, transfer_state: 'awaiting_confirmation', transfer_review_reason: null, transfer_review_detail: null })
      expect(error).toHaveBeenCalledTimes(1)
      expect(error.mock.calls[0]?.[2]).toMatchObject({ orderId, permanent: true, code: 'secret_key_required', statusCode: 403 })
      expect(String((error.mock.calls[0]?.[2] as { reason: string }).reason)).toContain('required permissions')
    }
    finally {
      error.mockRestore()
      warn.mockRestore()
    }
  })

  test('holds an expired unconfirmed transfer for review and keeps a cancelled order from opening a transfer', async () => {
    const { orderId, plan, credit } = await connectedWalletOrder('eur', true)
    expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
    const now = 1_790_000_000
    const provider: WalletTransferProvider = {
      destinationReady: async () => true,
      list: async () => ({ data: [], has_more: false }),
      available: async () => 3000,
      funding: async () => { throw new Error('An existing attempt must never obtain new funding parameters') },
      create: async () => { throw new Error('A cancelled or expired attempt must not write to Stripe') },
      recipientPayment: async () => { throw new Error('There is no recipient payment') },
    }
    await db.updateTable('order_connect_payments').set({
      transfer_funding_currency: 'usd', transfer_funding_cents: 1070, transfer_started_at: now - 360,
      transfer_fx_quote_id: 'fxq_wallet123', transfer_fx_expires_at: now - 60,
    }).where('id', '=', plan.id).execute()
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now)).toBe('review')
    await db.updateTable('orders').set({ status: 'CANCELLED' }).where('id', '=', orderId).execute()
    expect(await reconcileWalletTransfer(orderId, async () => provider, () => now - 90)).toBe('review')
    expect(await orderConnectPayment(orderId)).toMatchObject({ stripe_transfer_id: null, transfer_fx_quote_id: 'fxq_wallet123', transfer_state: 'review' })
  })

  test('verifies both balances for a partial reversal funded in USD and settled in EUR', async () => {
    const { plan, group } = await connectedWalletOrder('eur', true)
    const transfer: WalletTransfer = { id: transferId, livemode: false, destination, destination_payment: 'py_partial123',
      amount: 824, amount_reversed: 326, reversed: false, currency: 'usd', transfer_group: group,
      metadata: { tipamiConnectOrder: plan.uuid }, source_transaction: null, source_type: 'card' }
    const reversal: WalletReversal = { id: 'trr_partial123', amount: 326, currency: 'usd', source_refund: null,
      transfer: transferId, destination_payment_refund: 'pyr_partial123', metadata: {},
      balance_transaction: { source: transferId, currency: 'usd', amount: 326, net: 326 } }
    const expected = { sourceCents: 326, merchantCents: 300 }
    const provider = {
      recipientRefund: async (_account: string, id: string) => ({
        id, amount: 326, currency: 'usd', charge: 'py_partial123', status: 'succeeded' as const,
        balance_transaction: { source: id, currency: 'eur', net: -300 },
      }),
    }
    expect(await verifyWalletTransferReversal(plan, transfer, reversal, expected, provider)).toBe('matched')
    expect(await verifyWalletTransferReversal(plan, transfer, { ...reversal, balance_transaction: 'txn_partial123' }, expected, provider)).toBe('pending')
    expect(await verifyWalletTransferReversal(plan, transfer, {
      ...reversal, balance_transaction: { source: 'tr_otherorder123', currency: 'usd', amount: 326, net: 326 },
    }, expected, provider)).toBe('review')
    expect(await verifyWalletTransferReversal(plan, transfer, reversal, { ...expected, merchantCents: 301 }, provider)).toBe('review')
  })

  test('rechecks an open paid wallet transfer once and preserves its original Stripe attempt', async () => {
    const { orderId, plan, credit } = await connectedWalletOrder('eur', true)
    expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
    const previousAttempt = {
      transfer_started_at: 1_790_000_000, transfer_funding_currency: 'usd', transfer_funding_cents: 824,
      transfer_fx_quote_id: 'fxq_original123', transfer_fx_expires_at: 1_790_000_300,
    } as const
    await db.updateTable('order_connect_payments').set({ ...previousAttempt, transfer_state: 'review' })
      .where('id', '=', plan.id).execute()
    expect(await pendingWalletTransfers()).toMatchObject([{ orderId, currency: 'eur', merchantCents: plan.merchant_cents, state: 'review' }])
    expect((await marketplaceOverview()).wallet).toBe(1)
    expect(await Promise.all([recheckWalletTransfer(orderId), recheckWalletTransfer(orderId)])).toEqual([true, true])
    expect(await orderConnectPayment(orderId)).toMatchObject({ ...previousAttempt, transfer_state: 'awaiting_confirmation' })
    expect(database.connection().query("SELECT count(*) AS count FROM jobs WHERE queue = 'merchant-transfers'").get()).toEqual({ count: 1 })

    await db.updateTable('orders').set({ status: 'CANCELLED' }).where('id', '=', orderId).execute()
    expect(await pendingWalletTransfers()).toEqual([])
    expect((await marketplaceOverview()).wallet).toBe(0)
    expect(await recheckWalletTransfer(orderId)).toBe(false)
  })

  for (const currency of ['usd', 'eur'] as const) {
    test(`reconciles a ${currency.toUpperCase()} wallet support reversal once, then cancels only the remainder`, async () => {
      const walletOnly = currency === 'usd'
      const { orderId, businessId, plan, group, credit, cash, intent } = await connectedWalletOrder(currency, walletOnly, 800)
      expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
      await db.updateTable('orders').set({ status: 'SHIPPED' }).where('id', '=', orderId).execute()
      const sourceCents = walletOnly ? plan.merchant_cents : 1070
      const sourceCurrency = 'usd'
      const rate = plan.merchant_cents / sourceCents
      const recipientId = 'py_support123'
      await db.updateTable('order_connect_payments').set({
        stripe_transfer_id: transferId, transfer_state: 'settled', transfer_started_at: 1_790_000_000,
        transfer_funding_currency: sourceCurrency, transfer_funding_cents: sourceCents,
        transfer_fx_quote_id: walletOnly ? null : 'fxq_support123', transfer_fx_expires_at: walletOnly ? null : 1_790_000_300,
      }).where('id', '=', plan.id).execute()
      database.seed('ledger_entries', [{ uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business',
        party_id: businessId, kind: 'payout', amount_cents: -plan.merchant_cents, currency, external_reference: transferId }])
      if (cash) {
        database.seed('payments', [{ uuid: crypto.randomUUID(), order_id: orderId, payment_provider: 'stripe',
          method: 'creditCard', transaction_id: intent.id, amount: cash, currency, status: 'succeeded' }])
      }
      const approved = walletOnly ? 400 : cash + 10
      const merchantPart = 351
      const tax = approved - merchantPart
      const sourcePart = Math.round(merchantPart / rate)
      const order = await db.selectFrom('orders').where('id', '=', orderId).select('customer_id').executeTakeFirstOrThrow()
      const [issueId] = database.seed('order_issues', [{ uuid: crypto.randomUUID(), order_id: orderId,
        customer_id: order.customer_id, category: 'missing_item', resolution_type: 'refund', status: 'refund_pending',
        requested_cents: approved, approved_cents: approved, tax_refund_cents: tax, fault_party: 'merchant' }])
      const refunds: Awaited<ReturnType<IssueRefundProvider['create']>>[] = []
      const captured = { ...intent, status: 'succeeded' as const, amount_received: cash, latest_charge: chargeId }
      const issueProvider: IssueRefundProvider = {
        intent: async () => captured,
        refunds: async () => refunds,
        create: async (paymentId, amount, reference) => {
          expect(amount).toBe(cash)
          const refund = { id: 're_support123', payment_intent: paymentId, amount, currency,
            status: 'succeeded' as const, metadata: { tipamiOrderIssue: reference } }
          refunds.push(refund)
          return refund
        },
      }
      const transfer: WalletTransfer = { id: transferId, livemode: false, destination, destination_payment: recipientId,
        amount: sourceCents, amount_reversed: 0, reversed: false, currency: sourceCurrency, transfer_group: group,
        metadata: { tipamiConnectOrder: plan.uuid }, source_transaction: null, source_type: 'card' }
      const reversals: WalletReversal[] = []
      let cancellationId: number | undefined
      const reversalProvider: WalletReversalProvider = {
        list: async () => ({ data: [transfer], has_more: false }),
        recipientPayment: async (_account, id) => ({ id, livemode: false, paid: true, amount: sourceCents, currency: sourceCurrency,
          source_transfer: transferId, balance_transaction: { source: id, currency, net: plan.merchant_cents, exchange_rate: rate } }),
        reversals: async () => ({ data: reversals, has_more: false }),
        reverse: async (id, amount, reference, reason) => {
          expect(id).toBe(transferId)
          expect(amount).toBe(reason === 'support' ? sourcePart : sourceCents - sourcePart)
          transfer.amount_reversed += amount
          transfer.reversed = transfer.amount_reversed === sourceCents
          reversals.push({ id: reason === 'support' ? 'trr_support123' : 'trr_supportclose123', amount,
            currency: sourceCurrency, source_refund: null, transfer: id,
            destination_payment_refund: reason === 'support' ? 'pyr_support123' : 'pyr_supportclose123',
            metadata: reason === 'support' ? { tipamiOrderIssue: reference } : { tipamiCancellationId: reference },
            balance_transaction: { source: id, currency: sourceCurrency, amount, net: amount } })
          if (reason === 'support') {
            if (walletOnly)
              cancellationId = (await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())).id
            throw new Error('Stripe accepted the support reversal but its response was lost')
          }
        },
        recipientRefund: async (_account, id) => {
          const support = id === 'pyr_support123'
          return { id, amount: support ? sourcePart : sourceCents - sourcePart, currency: sourceCurrency,
            charge: recipientId, status: 'succeeded', balance_transaction: {
              source: id, currency, net: -(support ? merchantPart : plan.merchant_cents - merchantPart),
            } }
        },
      }
      const requestedAt = Date.now()
      const support = (attempt: number) => reconcileOrderIssueRefund(Number(issueId), requestedAt, attempt, false,
        async () => issueProvider, async () => reversalProvider)
      await support(0)
      expect(reversals).toHaveLength(1)
      assertDatabaseHas('order_wallet_transfer_reversals', { order_issue_id: issueId, source_cents: sourcePart, merchant_cents: merchantPart })
      await support(1)
      await support(2)
      expect(reversals).toHaveLength(1)
      expect(refunds).toHaveLength(walletOnly ? 0 : 1)
      assertDatabaseHas('order_issues', { id: issueId, status: walletOnly ? 'refund_superseded' : 'refunded' })
      if (walletOnly) {
        assertDatabaseCount('order_wallet_restorations', 0)
      }
      else {
        assertDatabaseHas('order_wallet_restorations', { order_issue_id: issueId, amount_cents: approved - cash })
        cancellationId = (await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())).id
      }
      const cancel = (attempt: number) => reconcileOrderCancellation(cancellationId!, attempt, async () => ({
        intent: async () => captured, refunds: async () => refunds,
        cancel: async () => { throw new Error('The card was captured') },
        refund: async () => { throw new Error('Support already refunded the full card tender') },
      }), async () => reversalProvider)
      await cancel(0)
      await cancel(1)
      await cancel(2)
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'refunded' })
      expect(reversals.map(row => row.amount)).toEqual([sourcePart, sourceCents - sourcePart])
      const payouts = await db.selectFrom('ledger_entries').where('order_id', '=', orderId).where('kind', '=', 'payout')
        .select('amount_cents').orderBy('id').execute()
      expect(payouts.map(row => row.amount_cents)).toEqual([-plan.merchant_cents, merchantPart, plan.merchant_cents - merchantPart])
      if (!walletOnly) {
        const [refund] = refunds
        if (!refund?.metadata?.tipamiOrderIssue)
          throw new Error('Missing support refund reference')
        const returned = { id: 'txn_returned', type: 'refund_failure' as const, amount: cash, fee: 0, net: cash,
          currency, exchange_rate: null, status: 'available' as const, source: refund.id }
        const failed = { ...refund, status: 'failed' as const,
          charge: { id: chargeId, amount_captured: cash, currency, paid: true, disputed: false, livemode: false,
            payment_intent: intent.id, metadata: intent.metadata },
          balance_transaction: { ...returned, id: 'txn_original', type: 'refund' as const, amount: -cash, net: -cash },
          failure_balance_transaction: returned,
        }
        await recordSupportRefundFailure(failed)
        const checkSettlement = () => readSupportRefundSettlement(issueId!, async () => failed, undefined, async () => reversalProvider)
        expect(await checkSettlement()).toMatchObject({
          state: 'available', cardCents: cash, walletCents: approved - cash,
          ledger: 'verified',
          connect: { state: 'verified', transferReversal: { cents: sourcePart, currency: sourceCurrency },
            merchantDebit: { cents: merchantPart, currency } },
        })
        assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'review' })
        assertDatabaseHas('order_wallet_restorations', { order_issue_id: issueId, amount_cents: approved - cash })
        const walletEntry = `support-refund:${refund.metadata.tipamiOrderIssue}:wallet`
        await db.updateTable('ledger_entries').set({ amount_cents: approved - cash + 1 })
          .where('external_reference', '=', walletEntry).execute()
        expect(await checkSettlement()).toMatchObject({ ledger: 'mismatch' })
        await db.updateTable('ledger_entries').set({ amount_cents: approved - cash })
          .where('external_reference', '=', walletEntry).execute()
        await db.updateTable('order_wallet_transfer_reversals').set({ stripe_refund_id: 're_other' })
          .where('order_issue_id', '=', issueId!).execute()
        expect(await checkSettlement()).toMatchObject({ connect: { state: 'mismatch' } })
        expect(reversals).toHaveLength(2)
      }
    })
  }

  for (const fullyCovered of [true, false]) {
    test(`cancels a connected ${fullyCovered ? 'wallet-only' : 'mixed-tender'} checkout and recovers one merchant reversal`, async () => {
      const { orderId, plan, group, credit, cash, intent } = await connectedWalletOrder('eur', fullyCovered)
      expect(await captureOrderWalletCredit(orderId, credit)).toBe(true)
      if (!fullyCovered) {
        database.seed('payments', [{ uuid: crypto.randomUUID(), order_id: orderId, transaction_id: intent.id,
          amount: cash, currency: 'eur', method: 'creditCard', status: 'succeeded', payment_provider: 'stripe' }])
      }
      const sourceCents = 1070
      await db.updateTable('order_connect_payments').set({ transfer_started_at: 1_790_000_000,
        transfer_funding_currency: 'usd', transfer_funding_cents: sourceCents,
        transfer_fx_quote_id: 'fxq_walletcancel', transfer_fx_expires_at: 1_790_000_300,
      }).where('id', '=', plan.id).execute()

      const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
      expect(cancellation.payment_state).toBe('pending')
      assertDatabaseHas('jobs', { queue: 'delivery-refunds' })
      expect(await db.selectFrom('order_wallet_allocations').where('order_id', '=', orderId).select('released_at').executeTakeFirst())
        .toMatchObject({ released_at: expect.any(Number) })

      const transfer: WalletTransfer = { id: transferId, livemode: false, destination, destination_payment: 'py_cancelwallet123',
        amount: sourceCents, amount_reversed: 0, reversed: false, currency: 'usd', transfer_group: group,
        metadata: { tipamiConnectOrder: plan.uuid }, source_transaction: null, source_type: 'card' }
      const reversals: WalletReversal[] = []
      const refunds: Awaited<ReturnType<OrderRefundProvider['refund']>>[] = []
      let foundTransfer = false
      let connectedRefundReady = false
      let reversalWrites = 0
      let cashWrites = 0
      let cardLoads = 0
      const loadCash = async (): Promise<OrderRefundProvider> => {
        cardLoads++
        return {
          intent: async () => ({ ...intent, status: 'succeeded', amount_received: cash, latest_charge: chargeId }),
          cancel: async () => { throw new Error('The card was captured') },
          refunds: async () => refunds,
          refund: async (_intent, amount, reference) => {
            cashWrites++
            expect(amount).toBe(cash)
            const refund = { id: 're_walletcancel123', amount, currency: 'eur', status: 'succeeded' as const,
              metadata: { tipamiCancellationId: reference } }
            refunds.push(refund)
            return refund
          },
        }
      }
      const provider: WalletReversalProvider = {
        list: async () => ({ data: foundTransfer ? [transfer] : [], has_more: false }),
        recipientPayment: async (_account, id) => ({ id, livemode: false, paid: true, amount: sourceCents, currency: 'usd',
          source_transfer: transferId, balance_transaction: { source: id, currency: 'eur', net: plan.merchant_cents } }),
        reversals: async () => ({ data: reversals, has_more: false }),
        reverse: async (id, amount, reference) => {
          reversalWrites++
          expect(id).toBe(transferId)
          expect(amount).toBe(sourceCents)
          transfer.reversed = true
          transfer.amount_reversed = amount
          reversals.push({ id: 'trr_walletcancel123', amount, currency: 'usd', source_refund: null, transfer: id,
            destination_payment_refund: 'pyr_walletcancel123', metadata: { tipamiCancellationId: reference },
            balance_transaction: null })
          throw new Error('Stripe accepted the reversal before the response was lost')
        },
        recipientRefund: async (_account, id) => ({ id, amount: sourceCents, currency: 'usd', charge: 'py_cancelwallet123', status: 'succeeded',
          balance_transaction: connectedRefundReady ? { source: id, currency: 'eur', net: -plan.merchant_cents } : null }),
      }
      const run = (attempt: number) => reconcileOrderCancellation(cancellation.id, attempt, loadCash, async () => provider)
      await run(0)
      expect(reversalWrites).toBe(0)
      await run(99)
      expect(await readCancellationRefundEvidence(cancellation.id, loadCash)).toMatchObject({
        state: 'verified', capturedCents: cash, refundedCents: cash, retryableCents: 0, merchantTransferUnconfirmed: true,
      })
      expect(reversalWrites).toBe(0)
      expect(await retryCancellationPayment(cancellation.id)).toBe(true)
      foundTransfer = true
      await run(1)
      await run(2)
      assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'pending' })
      reversals[0]!.balance_transaction = { source: transferId, currency: 'usd', amount: sourceCents, net: sourceCents }
      await run(3)
      assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'pending' })
      connectedRefundReady = true
      await run(4)
      expect(reversalWrites).toBe(1)
      expect(cashWrites).toBe(fullyCovered ? 0 : 1)
      if (fullyCovered) expect(cardLoads).toBe(0)
      assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
      assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', amount_cents: -plan.merchant_cents, external_reference: transferId })
      assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', amount_cents: plan.merchant_cents, external_reference: transferId })
      expect(database.connection().query("SELECT count(*) AS count FROM ledger_entries WHERE kind = 'payout'").get()).toEqual({ count: 2 })
    })
  }

  test('refunds a late mixed-tender card capture without reclaiming the released credit or starting a merchant transfer', async () => {
    const { orderId, credit, cash, intent } = await connectedWalletOrder('eur', false)
    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())
    expect(cancellation.payment_state).toBe('none')
    const captured = { ...intent, status: 'succeeded' as const, amount_received: cash, latest_charge: chargeId }
    expect(await settleOrderPaymentEvent(captured.id, captured.metadata, async () => ({
      publishableKey: 'pk_test_orderfixture', create: async () => captured, retrieve: async () => captured,
    }))).toBe(true)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'pending' })
    assertDatabaseHas('payments', { order_id: orderId, amount: cash, status: 'processing' })
    assertDatabaseHas('order_wallet_allocations', { order_id: orderId, amount_cents: credit, captured_at: null })
    let refunded = 0
    await reconcileOrderCancellation(cancellation.id, 0, async () => ({
      intent: async () => captured,
      cancel: async () => { throw new Error('The late capture needs a refund') },
      refunds: async () => [],
      refund: async (_intent, amount, reference) => {
        refunded += amount
        return { id: 're_latemixed123', status: 'succeeded', currency: 'eur', amount, metadata: { tipamiCancellationId: reference } }
      },
    }), async () => { throw new Error('No merchant transfer was started') })
    expect(refunded).toBe(cash)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    assertDatabaseHas('order_connect_payments', { order_id: orderId, transfer_started_at: null, stripe_transfer_id: null })
    expect(database.connection().query("SELECT count(*) AS count FROM jobs WHERE queue = 'merchant-transfers'").get()).toEqual({ count: 0 })
  })

  test('retries the saved USD allocation, then recognizes one transfer through reordered deliveries', async () => {
    const { orderId, businessId, intent, funds, plan } = await connectedOrder('usd')
    let available = false
    let failCreate = true
    let feeVisible = false
    const observed: number[] = []
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_orderfixture',
      destinationReady: async (id, associationId, stripeAccount) => {
        expect([id, associationId, stripeAccount]).toEqual([businessId, plan.business_connect_account_id, destination])
        return available
      },
      create: async (_order, reserved) => {
        expect(reserved).toMatchObject({ uuid: plan.uuid, stripe_account_id: plan.stripe_account_id, merchant_cents: plan.merchant_cents })
        expect((await orderConnectPayment(orderId))!.intent_started_at).toBeGreaterThan(0)
        observed.push(reserved!.merchant_cents)
        if (failCreate)
          throw new Error('The network closed while Stripe prepared the intent')
        return intent
      },
      retrieve: async () => intent,
      connectFunds: async () => ({ ...funds, fee: feeVisible ? funds.fee : null }),
    }
    const load = async () => provider
    const pending = await statementFor('business', businessId)
    expect(pending).toMatchObject({ outstandingCents: 0, pendingCents: 1190 })
    expect((await boardFor('linked-merchant'))?.active).toMatchObject([{ id: orderId, awaitingPayment: true, canCancel: true }])
    expect(await advanceOrder(orderId, 'PROCESSING')).toMatchObject({ ok: false })
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: false, reason: t('payment_errors.merchant_unavailable') })
    assertDatabaseCount('payments', 0)

    available = true
    expect((await preparePayment(orderId, buyer, load))?.configured).toBe(false)
    const startedAt = (await orderConnectPayment(orderId))!.intent_started_at
    failCreate = false
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true })
    expect(observed).toEqual([1190, 1190])
    expect((await orderConnectPayment(orderId))!.intent_started_at).toEqual(startedAt)

    intent.status = 'processing'
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: false, reason: 'The payment is still processing.' })
    expect(await nativeOrderPayment(orderId, buyer, load)).toMatchObject({ state: 'payment' })
    expect((await boardFor('linked-merchant'))?.active).toMatchObject([{ id: orderId, awaitingPayment: true, awaitingSettlement: false }])
    expect(await pendingDestinationSettlements()).toEqual([])
    expect((await marketplaceOverview()).destination).toBe(0)
    expect(await ordersForBuyer(buyer.visitorToken, buyer.userId)).toMatchObject([{ id: orderId, canPay: true }])
    assertDatabaseHas('payments', { order_id: orderId, provider_captured_at: null })
    intent.status = 'succeeded'
    intent.amount_received = intent.amount
    intent.latest_charge = chargeId
    expect(await confirmPayment(intent.id, buyer, load)).toEqual({ ok: true })
    assertDatabaseHas('payments', { order_id: orderId, status: 'processing' })
    expect(await pendingDestinationSettlements()).toMatchObject([{ orderId, amountCents: intent.amount, currency: 'usd' }])
    expect((await marketplaceOverview()).destination).toBe(1)
    const captured = await db.selectFrom('payments').where('order_id', '=', orderId).select('provider_captured_at').executeTakeFirstOrThrow()
    expect(captured.provider_captured_at).toBeGreaterThan(0)
    expect(await nativeOrderPayment(orderId, buyer, async () => { throw new Error('A recorded capture needs no Stripe request') })).toEqual({ state: 'complete' })
    expect(await ordersForBuyer(buyer.visitorToken, buyer.userId)).toMatchObject([{ id: orderId, canPay: false }])
    expect(await nativeOrderPayment(orderId, { ...buyer, visitorToken: 'differentbuyerdevice' }, load)).toBeNull()
    expect((await boardFor('linked-merchant'))?.active).toMatchObject([{ id: orderId, awaitingPayment: true, awaitingSettlement: true }])
    expect(await advanceOrder(orderId, 'PROCESSING')).toMatchObject({ ok: false })
    assertDatabaseCount('payments', 1)
    database.connection().query('UPDATE payments SET provider_captured_at = NULL WHERE order_id = ?').run(orderId)
    expect(await nativeOrderPayment(orderId, buyer, load)).toEqual({ state: 'complete' })
    const backfilled = await db.selectFrom('payments').where('order_id', '=', orderId).select('provider_captured_at').executeTakeFirstOrThrow()
    expect(backfilled.provider_captured_at).toBeGreaterThan(0)
    intent.status = 'processing'
    await settleOrderPaymentEvent(intent.id, intent.metadata, load)
    assertDatabaseHas('payments', { order_id: orderId, status: 'processing', provider_captured_at: backfilled.provider_captured_at })
    intent.status = 'succeeded'
    const recheck = (id: string, metadata: typeof intent.metadata) => settleOrderPaymentEvent(id, metadata, load)
    expect(await recheckDestinationSettlement(orderId + 1, recheck)).toBeNull()
    expect(await recheckDestinationSettlement(orderId, recheck)).toBe('pending')
    expect(await settleOrderPaymentEvent(intent.id, intent.metadata, load)).toBe(false)
    feeVisible = true
    funds.transfer!.destination = 'acct_othermerchant'
    expect(await settleOrderPaymentEvent(intent.id, intent.metadata, load)).toBe(false)
    funds.transfer!.destination = destination
    expect(await Promise.all([recheckDestinationSettlement(orderId, recheck), settleOrderPaymentEvent(intent.id, intent.metadata, load)]))
      .toEqual(['settled', true])
    expect(await recheckDestinationSettlement(orderId, async () => { throw new Error('Settlement was already recorded') })).toBe('settled')
    expect(await pendingDestinationSettlements()).toEqual([])
    expect((await marketplaceOverview()).destination).toBe(0)
    assertDatabaseHas('order_connect_payments', { order_id: orderId, stripe_charge_id: chargeId, stripe_transfer_id: transferId, stripe_fee_id: feeId })
    assertDatabaseHas('payments', { order_id: orderId, status: 'succeeded' })
    expect((await boardFor('linked-merchant'))?.active).toMatchObject([{ id: orderId, awaitingPayment: false, awaitingSettlement: false }])
    expect(await advanceOrder(orderId, 'PROCESSING')).toMatchObject({ ok: true, status: 'PROCESSING' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', amount_cents: -1190, external_reference: transferId, description_key: 'stripe_merchant_transfer' })
    expect(await statementFor('business', businessId)).toMatchObject({ outstandingCents: 0, paidOutCents: 1190, pendingCents: 0 })
    expect(database.connection().query("SELECT count(*) AS count FROM ledger_entries WHERE kind = 'payout'").get()).toEqual({ count: 1 })
  })

  test('reconciles an EUR checkout with a converted USD transfer and waits for both reversals', async () => {
    const { orderId, businessId, intent, funds: original } = await connectedOrder('eur')
    const convertedCents = Math.round(intent.amount * 1.08839)
    const balance = { amount: convertedCents, currency: 'usd', exchange_rate: 1.08839, source: chargeId }
    const funds = {
      ...original,
      charge: { ...original.charge, balance_transaction: balance },
      transfer: { ...original.transfer!, currency: 'usd', amount: convertedCents },
    }
    const load = async (): Promise<CheckoutProvider> => ({
      publishableKey: 'pk_test_orderfixture', create: async () => intent, retrieve: async () => intent,
      destinationReady: async () => true, connectFunds: async () => funds,
    })
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true })
    intent.status = 'succeeded'
    intent.amount_received = intent.amount
    intent.latest_charge = chargeId
    funds.transfer.amount++
    expect(await settleOrderPaymentEvent(intent.id, intent.metadata, load)).toBe(false)
    funds.transfer.amount--
    balance.source = 'ch_otherfixture'
    expect(await settleOrderPaymentEvent(intent.id, intent.metadata, load)).toBe(false)
    balance.source = chargeId
    expect(await confirmPayment(intent.id, buyer, load)).toEqual({ ok: true })
    assertDatabaseHas('payments', { order_id: orderId, status: 'succeeded' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', amount_cents: -1000, currency: 'eur' })
    const cancellation = await db.transaction(() => recordOrderCancellation(orderId, null), sqliteWriteOptions())

    const refundIntent = { ...intent, latest_charge: chargeId, transfer_data: intent.transfer_data!, application_fee_amount: intent.application_fee_amount! }
    type Refund = Awaited<ReturnType<OrderRefundProvider['refund']>>
    const refunds: Refund[] = []
    let requests = 0
    const provider: OrderRefundProvider = {
      intent: async () => refundIntent, connectFunds: async () => funds,
      cancel: async () => { throw new Error('A captured payment cannot be cancelled') },
      refunds: async () => refunds,
      refund: async (_intent, amount) => {
        requests++
        const refunded: Refund = { id: 're_connected123', status: 'succeeded', currency: 'eur', amount, metadata: {} }
        refunds.push(refunded)
        funds.charge.amount_refunded = amount
        return refunded
      },
    }
    await reconcileOrderCancellation(cancellation.id, 0, async () => provider)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'pending' })
    funds.transfer!.reversed = true
    funds.transfer!.amount_reversed = funds.transfer!.amount
    await reconcileOrderCancellation(cancellation.id, 1, async () => provider)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'pending' })

    funds.fee!.refunded = true
    funds.fee!.amount_refunded = funds.fee!.amount
    await reconcileOrderCancellation(cancellation.id, 2, async () => provider)
    await reconcileOrderCancellation(cancellation.id, 3, async () => provider)
    expect(requests).toBe(1)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'refunded', refund_amount: intent.amount })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', amount_cents: 1000, external_reference: transferId, description_key: 'stripe_transfer_reversal' })
    expect(await statementFor('business', businessId)).toMatchObject({ outstandingCents: 0, paidOutCents: 0, pendingCents: 0 })
    expect(database.connection().query("SELECT count(*) AS count FROM ledger_entries WHERE kind = 'payout'").get()).toEqual({ count: 2 })
  })

  test('requires review instead of reusing an expired Stripe creation attempt', async () => {
    const { orderId, intent } = await connectedOrder('usd')
    const expired = Math.floor(Date.now() / 1000) - 24 * 60 * 60
    database.connection().query('UPDATE order_connect_payments SET intent_started_at = ? WHERE order_id = ?').run(expired, orderId)
    let created = false
    const load = async (): Promise<CheckoutProvider> => ({
      publishableKey: 'pk_test_orderfixture', retrieve: async () => intent, destinationReady: async () => true,
      create: async () => {
        created = true
        return intent
      },
    })
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({
      configured: false, reason: t('payment_errors.attempt_review'),
    })
    expect(created).toBe(false)
    expect((await orderConnectPayment(orderId))?.intent_started_at).toBe(expired)
  })

  test('reopens a confirmed support refund when Stripe reports a matching late failure', async () => {
    const { orderId, intent, funds } = await connectedOrder('eur')
    const order = await db.selectFrom('orders').where('id', '=', orderId).select(['customer_id', 'business_id']).executeTakeFirstOrThrow()
    const issueUuid = crypto.randomUUID()
    const refundId = 're_latesupportfailure'
    database.seed('payments', [{ uuid: crypto.randomUUID(), order_id: orderId, transaction_id: intent.id,
      payment_provider: 'stripe', method: 'creditCard', amount: intent.amount, currency: 'EUR', status: 'succeeded' }])
    const [issueId] = database.seed('order_issues', [{ uuid: issueUuid, order_id: orderId, customer_id: order.customer_id,
      category: 'missing_item', status: 'refunded', resolution_type: 'refund', approved_cents: 400, requested_cents: 400,
      fault_party: 'merchant', stripe_refund_id: refundId, resolved_at: new Date().toISOString() }])
    const [entryId] = database.seed('ledger_entries', [{ uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business',
      party_id: order.business_id, amount_cents: -400, currency: 'eur', kind: 'refund', external_reference: `support-refund:${issueUuid}:business` }])
    const [cancellationId] = database.seed('delivery_cancellations', [{ uuid: crypto.randomUUID(), order_id: orderId, source: 'kitchen', payment_state: 'refunded' }])
    const { stripe } = await import('@stacksjs/payments')
    const deliver = async (fields: Record<string, unknown> = {}) => {
      const payload = JSON.stringify({ id: 'evt_latesupportfailure', type: 'refund.failed', livemode: false,
        data: { object: { id: refundId, payment_intent: intent.id, amount: 400, currency: 'eur', status: 'failed',
          metadata: { tipamiOrderIssue: issueUuid }, ...fields } } })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
      return await receiveOrderPaymentWebhook(new Request('https://tipami.example.invalid/api/payment/order-webhook', {
        method: 'POST', body: payload, headers: { 'stripe-signature': signature },
      }))
    }

    expect((await deliver({ payment_intent: 'pi_otherorder' })).status).toBe(200)
    expect((await deliver({ amount: 401 })).status).toBe(200)
    assertDatabaseHas('order_issues', { id: issueId, status: 'refunded' })
    expect((await deliver({ failure_reason: 'lost_or_stolen_card' })).status).toBe(200)
    expect((await deliver()).status).toBe(200)
    expect((await openAdminOrderIssues(true)).filter(row => row.id === issueId)).toMatchObject([
      { status: 'refund_settlement_review', recentResolution: false, refundConfirmed: false, historicalRefund: false, settlementReviewRefundId: refundId,
        reviewReason: 'provider_refused', reviewDetail: 'refund_failed: lost_or_stolen_card' },
    ])
    assertDatabaseHas('delivery_cancellations', {
      id: cancellationId, payment_state: 'review', review_reason: 'provider_refused', review_detail: 'refund_failed: lost_or_stolen_card',
    })
    assertDatabaseHas('ledger_entries', { id: entryId, amount_cents: -400 })
    expect(database.connection().query('SELECT id FROM ledger_entries WHERE external_reference = ?')
      .all(`support-refund:${issueUuid}:business`)).toHaveLength(1)

    let providerCalls = 0
    const provider = async () => { providerCalls++; return null }
    const [anotherIssue] = database.seed('order_issues', [{ uuid: crypto.randomUUID(), order_id: orderId, customer_id: order.customer_id,
      category: 'wrong_item', status: 'refund_pending', resolution_type: 'refund', approved_cents: 100, requested_cents: 100 }])
    await reconcileOrderIssueRefund(anotherIssue!, Date.now(), 0, false, provider)
    // Held behind the failed refund, which the queue links to; it has no reason of its own.
    assertDatabaseHas('order_issues', { id: anotherIssue, status: 'refund_review', review_reason: null, review_detail: null })
    await db.updateTable('orders').set({ status: 'CANCELLED' }).where('id', '=', orderId).execute()
    await db.updateTable('delivery_cancellations').set({ payment_state: 'pending' }).where('id', '=', cancellationId!).execute()
    await reconcileOrderCancellation(cancellationId!, 0, provider)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'review' })
    expect(providerCalls).toBe(0)

    const balance = { id: 'txn_returned', type: 'refund_failure' as const, amount: 440, fee: 0, net: 440,
      currency: 'usd', exchange_rate: 1.1, status: 'pending' as const, source: refundId }
    const evidence = { id: refundId, status: 'failed', amount: 400, currency: 'eur', payment_intent: intent.id,
      metadata: { tipamiOrderIssue: issueUuid },
      charge: { id: chargeId, amount_captured: intent.amount, currency: 'eur', paid: true, disputed: false, livemode: false, payment_intent: intent.id, metadata: intent.metadata },
      balance_transaction: { ...balance, id: 'txn_original', type: 'refund' as const, amount: -420, net: -420, exchange_rate: 1.05 },
      failure_balance_transaction: balance,
    }
    expect(await readSupportRefundSettlement(issueId!, async id => {
      expect(id).toBe(refundId)
      return evidence
    })).toEqual({ state: 'pending', cardCents: 400, walletCents: 0, currency: 'eur', ledger: 'verified',
      balance: { amountCents: 440, netCents: 440, feeCents: 0, currency: 'usd' }, connect: { state: 'pending' } })
    expect(await readSupportRefundSettlement(issueId!, async () => ({ ...evidence, failure_balance_transaction: { ...balance, status: 'available' } })))
      .toMatchObject({ state: 'available' })
    const expectedAvailableAt = '2026-12-14T00:00:00.000Z'
    const availability = { ...balance, available_on: Date.parse(expectedAvailableAt) / 1000 }
    const pending = await readSupportRefundSettlement(issueId!, async () => ({
      ...evidence, failure_balance_transaction: availability,
    }))
    expect(pending).toMatchObject({ state: 'pending', balance: { expectedAvailableAt } })
    const available = await readSupportRefundSettlement(issueId!, async () => ({
      ...evidence, failure_balance_transaction: { ...availability, status: 'available' },
    }))
    expect(available?.balance?.expectedAvailableAt).toBeUndefined()
    const invalidAvailability = await readSupportRefundSettlement(issueId!, async () => ({
      ...evidence, failure_balance_transaction: { ...balance, available_on: Number.MAX_SAFE_INTEGER },
    }))
    expect(invalidAvailability?.balance?.expectedAvailableAt).toBeUndefined()
    const returnedWithoutRate = { ...balance, amount: 420, net: 420, exchange_rate: null }
    expect(await readSupportRefundSettlement(issueId!, async () => ({ ...evidence, failure_balance_transaction: returnedWithoutRate })))
      .toEqual({ state: 'pending', cardCents: 400, walletCents: 0, currency: 'eur', ledger: 'verified',
        balance: { amountCents: 420, netCents: 420, feeCents: 0, currency: 'usd' }, connect: { state: 'pending' } })
    expect(await readSupportRefundSettlement(issueId!, async () => ({
      ...evidence, failure_balance_transaction: { ...returnedWithoutRate, status: 'available' },
    }))).toMatchObject({ state: 'available' })
    expect(await readSupportRefundSettlement(issueId!, async () => ({
      ...evidence, failure_balance_transaction: { ...returnedWithoutRate, amount: 419, net: 419 },
    }))).toMatchObject({ state: 'mismatch' })
    expect(await readSupportRefundSettlement(issueId!, async () => ({
      ...evidence, failure_balance_transaction: { ...returnedWithoutRate, source: 're_different' },
    }))).toMatchObject({ state: 'mismatch' })
    expect(await readSupportRefundSettlement(issueId!, async () => ({ ...evidence, failure_balance_transaction: { ...balance, source: 're_different' } })))
      .toMatchObject({ state: 'mismatch' })
    expect(await readSupportRefundSettlement(issueId!, async () => ({ ...evidence, failure_balance_transaction: null })))
      .toMatchObject({ state: 'awaiting_return' })
    expect(await readSupportRefundSettlement(issueId!, async () => ({
      ...evidence, failure_balance_transaction: null, failure_reason: 'charge_for_pending_refund_disputed',
    }))).toMatchObject({ state: 'disputed' })
    expect(await readSupportRefundSettlement(issueId!, async () => ({
      ...evidence, charge: { ...evidence.charge, disputed: true }, failure_balance_transaction: { ...balance, status: 'available' },
    }))).toMatchObject({ state: 'disputed', ledger: 'verified', balance: { netCents: 440, currency: 'usd' } })
    assertDatabaseHas('order_issues', { id: issueId, status: 'refund_settlement_review' })

    await db.updateTable('ledger_entries').set({ currency: 'usd' }).where('id', '=', entryId!).execute()
    expect(await readSupportRefundSettlement(issueId!, async () => evidence)).toMatchObject({ state: 'pending', ledger: 'mismatch' })
    await db.updateTable('ledger_entries').set({ currency: 'eur' }).where('id', '=', entryId!).execute()

    await db.updateTable('order_connect_payments').set({
      stripe_charge_id: chargeId, stripe_transfer_id: transferId, stripe_fee_id: feeId,
    }).where('order_id', '=', orderId).execute()
    const transferAmount = Math.round(funds.transfer!.amount * 1.05)
    const destinationFunds = {
      charge: { ...funds.charge, balance_transaction: { amount: transferAmount, currency: 'usd', exchange_rate: 1.05, source: chargeId } },
      transfer: { ...funds.transfer!, amount: transferAmount, amount_reversed: 420, currency: 'usd' },
      fee: { ...funds.fee!, amount_refunded: 67 },
    }
    const reversal = { id: 'trr_failedcard', amount: 420, currency: 'usd', transfer: transferId, source_refund: refundId }
    const linkedEvidence = { ...evidence, failure_balance_transaction: returnedWithoutRate, transfer_reversal: reversal.id }
    const connectProvider = {
      funds: async (id: string) => {
        expect(id).toBe(chargeId)
        return destinationFunds
      },
      reversal: async (transfer: string, id: string) => {
        expect(transfer).toBe(transferId)
        expect(id).toBe(reversal.id)
        return reversal
      },
    }
    expect(await readSupportRefundSettlement(issueId!, async () => linkedEvidence, connectProvider)).toMatchObject({
      state: 'pending',
      connect: { state: 'verified', transferReversal: { cents: 420, currency: 'usd' }, chargeFeeRefunded: { cents: 67, currency: 'eur' } },
    })
    expect(await readSupportRefundSettlement(issueId!, async () => evidence, connectProvider))
      .toMatchObject({ connect: { state: 'pending' } })
    expect(await readSupportRefundSettlement(issueId!, async () => linkedEvidence, {
      ...connectProvider, reversal: async () => ({ ...reversal, source_refund: 're_different' }),
    })).toMatchObject({ connect: { state: 'mismatch' } })
    expect(await readSupportRefundSettlement(issueId!, async () => linkedEvidence, {
      ...connectProvider, funds: async () => { throw new Error('Stripe unavailable') },
    })).toMatchObject({ state: 'pending', connect: { state: 'unavailable' } })
    expect(await readSupportRefundSettlement(anotherIssue!, provider)).toBeNull()
    expect(providerCalls).toBe(0)
  })

  test.each(['original payment', 'separate adjustment'])('reopens a cancelled order after a late %s refund failure only if money is still owed', async (kind) => {
    const adjustment = kind === 'separate adjustment'
    const orderUuid = crypto.randomUUID()
    const cancellationUuid = crypto.randomUUID()
    const [orderId] = database.seed('orders', [{ uuid: orderUuid, order_type: 'PICKUP', status: 'CANCELLED', currency: 'USD', total_amount: 1380 }])
    const [cancellationId] = database.seed('delivery_cancellations', [{
      uuid: cancellationUuid, order_id: orderId, source: 'kitchen', payment_state: 'refunded',
    }])
    const changeUuid = crypto.randomUUID()
    const [paymentId] = adjustment ? [] : database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, amount: 1380, refund_amount: 1380, status: 'refunded',
      payment_provider: 'stripe', method: 'creditCard', transaction_id: 'pi_latecancellation', currency: 'USD',
    }])
    const [changeId] = adjustment ? database.seed('order_adjustments', [{
      uuid: changeUuid, order_id: orderId, kind: 'tip', status: 'applied', amount_cents: 1380,
      payment_reference: 'pi_latecancellation', payload: JSON.stringify({ tipCents: 1380, refund: { cents: 1380, cancellation: cancellationId } }),
    }]) : []
    const intent = {
      id: 'pi_latecancellation', status: 'succeeded', amount: 1380, amount_received: 1380,
      currency: 'usd', livemode: false, metadata: {
        orderId: String(orderId), orderUuid, ...(adjustment ? { orderAdjustment: changeUuid } : {}),
      },
    }
    const failure = {
      id: 're_latecancellation', payment_intent: intent.id, amount: 1100, currency: 'usd', status: 'failed',
      metadata: adjustment ? { smakeloCancellationId: cancellationUuid } : { tipamiCancellationId: cancellationUuid },
    }
    const support = { ...failure, id: 're_earliersupport', amount: 280, status: 'succeeded', metadata: {} }
    const replacement = { ...failure, id: 're_laterreplacement', status: 'succeeded' }
    const { stripe } = await import('@stacksjs/payments')
    const retrieve = spyOn(stripe.paymentIntents, 'retrieve').mockResolvedValue(intent as never)
    let providerRefunds = [failure, support, replacement]
    const list = spyOn(stripe.refunds, 'list').mockImplementation(() => (async function* () {
      yield* providerRefunds
    })() as never)
    const create = spyOn(stripe.refunds, 'create').mockImplementation(async () => { throw new Error('A failure webhook never creates a refund') })
    async function deliver(fields: Partial<typeof failure> = {}) {
      const payload = JSON.stringify({ id: 'evt_latecancellation', type: 'refund.failed', livemode: false,
        data: { object: { ...failure, ...fields } } })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
      return (await receiveOrderPaymentWebhook(new Request('https://tipami.example.invalid/api/payment/order-webhook', {
        method: 'POST', body: payload, headers: { 'stripe-signature': signature },
      }))).status
    }
    try {
      expect(await deliver({ payment_intent: 'pi_anotherorder' })).toBe(200)
      expect(retrieve).not.toHaveBeenCalled()
      // Ask Stripe to retry if its history does not yet corroborate the failure.
      providerRefunds = [support]
      expect(await deliver()).toBe(503)
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'refunded' })
      providerRefunds = [failure, support, replacement]
      expect(await deliver()).toBe(200)
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'refunded' })

      providerRefunds = [failure, support]
      expect(await deliver({ amount: 1110 })).toBe(200)
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'refunded' })
      expect(await deliver()).toBe(200)
      expect(await deliver()).toBe(200)
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'review' })
      expect(await readCancellationRefundEvidence(cancellationId!)).toEqual({
        state: 'verified', currency: 'usd', capturedCents: 1380, refundedCents: 280, pendingCents: 0, retryableCents: 1100,
        cardUnavailable: false, disputed: false,
      })
      if (adjustment) {
        const change = await db.selectFrom('order_adjustments').where('id', '=', changeId!).select('payload').executeTakeFirstOrThrow()
        expect(JSON.parse(String(change.payload))).toEqual({
          tipCents: 1380, refund: { cents: 280, cancellation: cancellationId, needsReview: true },
        })
      }
      else {
        assertDatabaseHas('payments', { id: paymentId, status: 'partiallyRefunded', refund_amount: 280 })
      }
      expect(create).not.toHaveBeenCalled()

      providerRefunds = [failure, support, replacement]
      expect(await retryCancellationPayment(cancellationId!)).toBe(true)
      await reconcileOrderCancellation(cancellationId!, 0)
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'refunded' })
      if (adjustment) {
        const change = await db.selectFrom('order_adjustments').where('id', '=', changeId!).select('payload').executeTakeFirstOrThrow()
        expect(JSON.parse(String(change.payload))).toEqual({ tipCents: 1380, refund: { cents: 1380, cancellation: cancellationId } })
      }
      else {
        assertDatabaseHas('payments', { id: paymentId, status: 'refunded', refund_amount: 1380 })
      }
      expect(await deliver()).toBe(200)
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'refunded' })
      expect(create).not.toHaveBeenCalled()
    }
    finally {
      create.mockRestore()
      list.mockRestore()
      retrieve.mockRestore()
    }
  })

  test.each([
    { currency: 'usd', method: 'wallet_credit' as const, rate: 1, totalCents: 1200, refundCents: 450, taxCents: 45 },
    { currency: 'eur', method: 'external_transfer' as const, rate: 1.08, totalCents: 1200, refundCents: 450, taxCents: 30 },
  ])('resolves direct $currency failed card refunds via $method only after full verification and handles subsequent cancellation', async ({ currency, method, rate, totalCents, refundCents, taxCents }) => {
    const [marketId] = database.seed('markets', [factory.market({ slug: `direct-reimburse-${currency}`, currency })])
    const [businessId] = database.seed('businesses', [factory.business({ slug: `direct-kitchen-${currency}`, market_id: marketId, is_partner: 1 })])
    const [customerId] = database.seed('customers', [{ name: 'Direct Buyer', email: `direct-${currency}@example.invalid`, avatar: '' }])
    const [operatorId] = database.seed('users', [{ name: 'Operator', email: `op-direct-${currency}@example.invalid`, password: 'x' }])
    const orderUuid = crypto.randomUUID()
    const issueUuid = crypto.randomUUID()
    const trackingToken = `direct-reimb-${currency}`
    const intentId = `pi_direct_reimb_${currency}`
    const chargeId = `ch_direct_reimb_${currency}`
    const refundId = `re_direct_reimb_${currency}`

    const [orderId] = database.seed('orders', [{
      uuid: orderUuid, tracking_token: trackingToken, business_id: businessId, customer_id: customerId,
      status: 'DELIVERED', order_type: 'PICKUP', total_amount: totalCents, currency: currency.toUpperCase(),
    }])
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, amount: totalCents, refund_amount: 0, status: 'succeeded',
      payment_provider: 'stripe', method: 'creditCard', transaction_id: intentId, currency: currency.toUpperCase(),
    }])
    const [issueId] = database.seed('order_issues', [{
      uuid: issueUuid, order_id: orderId, customer_id: customerId, category: 'missing_item',
      status: 'refund_settlement_review', resolution_type: 'refund', requested_cents: refundCents, approved_cents: refundCents,
      tax_refund_cents: taxCents, fault_party: 'merchant', stripe_refund_id: refundId,
    }])
    database.seed('ledger_entries', [
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'order_revenue', amount_cents: totalCents - taxCents, currency },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'tax', party_id: 0, kind: 'tax_collected', amount_cents: taxCents, currency },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'refund', amount_cents: -(refundCents - taxCents), currency, external_reference: `support-refund:${issueUuid}:business` },
      ...(taxCents > 0 ? [{ uuid: crypto.randomUUID(), order_id: orderId, party_type: 'tax', party_id: 0, kind: 'refund', amount_cents: -taxCents, currency, external_reference: `support-refund:${issueUuid}:tax` }] : []),
    ])

    const settledCents = Math.round(refundCents * rate)
    const balance = {
      id: `txn_ret_${currency}`, type: 'refund_failure' as const, amount: settledCents, fee: 0, net: settledCents,
      currency: 'usd', exchange_rate: rate === 1 ? null : rate, status: 'available' as const, source: refundId,
    }
    const evidence = {
      id: refundId, status: 'failed' as const, amount: refundCents, currency, payment_intent: intentId,
      metadata: { tipamiOrderIssue: issueUuid },
      charge: {
        id: chargeId, amount_captured: totalCents, currency, paid: true, disputed: false, livemode: false,
        payment_intent: intentId, metadata: { orderId: String(orderId), orderUuid },
      },
      balance_transaction: { ...balance, id: `txn_orig_${currency}`, type: 'refund' as const, amount: -settledCents, net: -settledCents },
      failure_balance_transaction: balance,
    }
    const ref = method === 'external_transfer' ? `SEPA-REF-${currency.toUpperCase()}-1001` : undefined

    // Validation & unverified state guards
    expect(await resolveSupportRefundSettlement(issueId!, operatorId!, { method: 'cash' }, async () => evidence))
      .toMatchObject({ ok: false, status: 422, code: 'invalid_method' })
    if (method === 'external_transfer') {
      expect(await resolveSupportRefundSettlement(issueId!, operatorId!, { method, expectedAmountCents: refundCents, reference: ' ' }, async () => evidence))
        .toMatchObject({ ok: false, status: 422, code: 'missing_reference' })
    }
    expect(await resolveSupportRefundSettlement(issueId!, operatorId!, { method, expectedAmountCents: refundCents + 1, reference: ref }, async () => evidence))
      .toMatchObject({ ok: false, status: 422, code: 'amount_mismatch' })
    expect(await resolveSupportRefundSettlement(issueId!, operatorId!, { method, expectedAmountCents: refundCents, reference: ref },
      async () => ({ ...evidence, failure_balance_transaction: { ...balance, status: 'pending' } })))
      .toMatchObject({ ok: false, status: 409, code: 'settlement_not_available' })
    expect(await resolveSupportRefundSettlement(issueId!, operatorId!, { method, expectedAmountCents: refundCents, reference: ref },
      async () => ({ ...evidence, charge: { ...evidence.charge, disputed: true } })))
      .toMatchObject({ ok: false, status: 409, code: 'disputed' })

    // Verified resolution
    const resolved = await resolveSupportRefundSettlement(issueId!, operatorId!, {
      method, expectedAmountCents: refundCents, reference: ref, note: 'Verified return and reimbursed buyer',
    }, async () => evidence)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok)
      return
    expect(resolved.reimbursement).toMatchObject({
      method, amountCents: refundCents, currency, originalStripeRefundId: refundId,
    })
    assertDatabaseHas('order_issues', { id: issueId, status: 'refund_reimbursed', stripe_refund_id: refundId, approved_cents: refundCents })
    assertDatabaseCount('order_issue_reimbursements', 1)

    // Cannot reimburse twice
    expect(await resolveSupportRefundSettlement(issueId!, operatorId!, { method, expectedAmountCents: refundCents, reference: ref }, async () => evidence))
      .toMatchObject({ ok: false, status: 404, code: 'not_found' })

    if (method === 'wallet_credit') {
      expect(await walletCreditBalance([customerId!], currency)).toBe(refundCents)
      assertDatabaseHas('ledger_entries', {
        order_id: orderId, party_type: 'platform', kind: 'refund', amount_cents: refundCents, currency,
        external_reference: `support-reimbursement:${resolved.reimbursement.uuid}:wallet`,
      })
    }
    else {
      expect(await walletCreditBalance([customerId!], currency)).toBe(0)
    }

    // Both Marketplace operators and buyers see the verified reimbursement outcome
    const adminQueue = await openAdminOrderIssues(true, orderId)
    expect(adminQueue).toMatchObject([{
      id: issueId, status: 'refund_reimbursed', recentResolution: true, refundConfirmed: false,
      reimbursement: { method, amountCents: refundCents, currency, originalStripeRefundId: refundId, reference: resolved.reimbursement.reference },
    }])

    // Cancel after resolution: only the un-reimbursed remainder (totalCents - refundCents) is requested from Stripe
    const cancellation = await db.transaction(() => recordOrderCancellation(orderId!, operatorId!, null, 'kitchen'), sqliteWriteOptions())
    if (method === 'wallet_credit')
      expect(await walletCreditBalance([customerId!], currency)).toBe(refundCents)

    const refundRequests: number[] = []
    const failedSupportRefund = {
      id: refundId, payment_intent: intentId, amount: refundCents, currency, status: 'failed' as const,
      metadata: { tipamiOrderIssue: issueUuid },
    }
    const cancelProvider: OrderRefundProvider = {
      intent: async () => ({
        id: intentId, amount: totalCents, amount_received: totalCents, currency, livemode: false,
        status: 'succeeded', metadata: { orderId: String(orderId), orderUuid },
        transfer_data: null, latest_charge: chargeId, application_fee_amount: null,
      }),
      cancel: async () => { throw new Error('Should not cancel succeeded intent') },
      refunds: async () => [failedSupportRefund],
      refund: async (_intent, amount, cancellationUuid) => {
        refundRequests.push(amount)
        return {
          id: `re_cancel_${currency}`, payment_intent: intentId, amount, currency, status: 'succeeded',
          metadata: { tipamiCancellationId: cancellationUuid },
        }
      },
    }
    await reconcileOrderCancellation(cancellation.id, 0, async () => cancelProvider)
    expect(refundRequests).toEqual([totalCents - refundCents])
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'refunded', refund_amount: totalCents })

    // Verify ledger balance after full cancellation
    const sumParty = (party: string) => {
      const row = database.connection().query<{ total: number }, [number, string]>(
        'SELECT COALESCE(SUM(amount_cents), 0) AS total FROM ledger_entries WHERE order_id = ? AND party_type = ?',
      ).get(orderId!, party)
      return Number(row?.total ?? 0)
    }
    expect(sumParty('business')).toBe(0)
    expect(sumParty('tax')).toBe(0)
    expect(sumParty('platform')).toBe(method === 'wallet_credit' ? refundCents : 0)
  })

  test.each([
    { currency: 'usd', country: 'US', rate: 1 },
    { currency: 'eur', country: 'DE', rate: 1.05 },
  ])('resolves $currency Connect destination failed card refunds only after Connect reversal verification, then cancels cleanly', async ({ currency, country, rate }) => {
    const [marketId] = database.seed('markets', [factory.market({ slug: `connect-reimb-${currency}`, currency })])
    const [businessId] = database.seed('businesses', [factory.business({ slug: `connect-biz-${currency}`, market_id: marketId, is_partner: 1 })])
    const [accountId] = database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(), business_id: businessId, stripe_account_id: destination, country,
    }])
    const [customerId] = database.seed('customers', [{ name: 'Connect Buyer', email: `conn-${currency}@example.invalid`, avatar: '' }])
    const [operatorId] = database.seed('users', [{ name: 'Operator', email: `op-conn-${currency}@example.invalid`, password: 'x' }])
    const orderUuid = crypto.randomUUID()
    const connectUuid = crypto.randomUUID()
    const issueUuid = crypto.randomUUID()
    const intentId = `pi_conn_reimb_${currency}`
    const chargeId = `ch_conn_reimb_${currency}`
    const transferId = `tr_conn_reimb_${currency}`
    const feeId = `fee_conn_reimb_${currency}`
    const refundId = `re_conn_reimb_${currency}`
    const reversalId = `trr_conn_reimb_${currency}`

    const totalCents = 1000
    const merchantCents = 800
    const platformCents = 120
    const taxCents = 80
    const feeCents = platformCents + taxCents
    const refundCents = 400
    const settledTotal = Math.round(totalCents * rate)
    const settledRefund = Math.round(refundCents * rate)

    const [orderId] = database.seed('orders', [{
      uuid: orderUuid, tracking_token: `conn-reimb-${currency}`, business_id: businessId, customer_id: customerId,
      status: 'DELIVERED', order_type: 'PICKUP', total_amount: totalCents, currency: currency.toUpperCase(),
    }])
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, amount: totalCents, refund_amount: 0, status: 'succeeded',
      payment_provider: 'stripe', method: 'creditCard', transaction_id: intentId, currency: currency.toUpperCase(),
    }])
    database.seed('order_connect_payments', [{
      uuid: connectUuid, order_id: orderId, business_connect_account_id: accountId, stripe_account_id: destination,
      currency, total_cents: totalCents, cash_cents: totalCents, wallet_credit_cents: 0,
      merchant_cents: merchantCents, platform_cents: platformCents, courier_cents: 0, tax_cents: taxCents,
      stripe_charge_id: chargeId, stripe_transfer_id: transferId, stripe_fee_id: feeId,
    }])
    const [issueId] = database.seed('order_issues', [{
      uuid: issueUuid, order_id: orderId, customer_id: customerId, category: 'wrong_item',
      status: 'refund_settlement_review', resolution_type: 'refund', requested_cents: refundCents, approved_cents: refundCents,
      tax_refund_cents: 0, fault_party: 'merchant', stripe_refund_id: refundId,
    }])
    database.seed('ledger_entries', [
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'order_revenue', amount_cents: merchantCents, currency },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'platform', party_id: 0, kind: 'service_fee', amount_cents: platformCents, currency },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'tax', party_id: 0, kind: 'tax_collected', amount_cents: taxCents, currency },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'payout', amount_cents: -merchantCents, currency, external_reference: transferId },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'payout', amount_cents: 320, currency, external_reference: `support-connect-refund:${issueUuid}:${reversalId}` },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'refund', amount_cents: -refundCents, currency, external_reference: `support-refund:${issueUuid}:business` },
    ])

    const balance = {
      id: `txn_conn_ret_${currency}`, type: 'refund_failure' as const, amount: settledRefund, fee: 0, net: settledRefund,
      currency: 'usd', exchange_rate: rate === 1 ? null : rate, status: 'available' as const, source: refundId,
    }
    const evidence = {
      id: refundId, status: 'failed' as const, amount: refundCents, currency, payment_intent: intentId,
      metadata: { tipamiOrderIssue: issueUuid }, transfer_reversal: reversalId,
      charge: {
        id: chargeId, amount_captured: totalCents, currency, paid: true, disputed: false, livemode: false,
        payment_intent: intentId, metadata: { orderId: String(orderId), orderUuid },
      },
      balance_transaction: { ...balance, id: `txn_conn_orig_${currency}`, type: 'refund' as const, amount: -settledRefund, net: -settledRefund },
      failure_balance_transaction: balance,
    }
    let chargeRefunded = 0
    let transferReversed = settledRefund
    let feeRefunded = 80
    const connectFunds = async () => ({
      charge: {
        id: chargeId, livemode: false, payment_intent: intentId, currency, amount: totalCents, amount_captured: totalCents,
        amount_refunded: chargeRefunded, paid: true, captured: true, transfer_data: { destination, amount: totalCents },
        transfer: transferId, application_fee: feeId, application_fee_amount: feeCents,
        ...(currency !== 'usd' ? { balance_transaction: { amount: settledTotal, currency: 'usd', exchange_rate: rate, source: chargeId } } : {}),
      },
      transfer: {
        id: transferId, livemode: false, destination, source_transaction: chargeId, currency: 'usd',
        amount: settledTotal, reversed: transferReversed === settledTotal, amount_reversed: transferReversed,
      },
      fee: {
        id: feeId, livemode: false, account: destination, currency, amount: feeCents, amount_refunded: feeRefunded,
        originating_transaction: chargeId, charge: chargeId, refunded: feeRefunded === feeCents,
      },
    })
    const connectProvider = {
      funds: connectFunds,
      reversal: async () => ({ id: reversalId, amount: settledRefund, currency: 'usd', transfer: transferId, source_refund: refundId }),
    }

    // Refuse clearing if Connect reversal cannot be verified
    expect(await resolveSupportRefundSettlement(issueId!, operatorId!, {
      method: 'wallet_credit', expectedAmountCents: refundCents,
    }, async () => ({ ...evidence, transfer_reversal: null }), connectProvider))
      .toMatchObject({ ok: false, status: 409, code: 'connect_unverified' })

    // Succeeds once Stripe returned balance, ledger, and Connect reversals all verify
    const resolved = await resolveSupportRefundSettlement(issueId!, operatorId!, {
      method: 'wallet_credit', expectedAmountCents: refundCents,
    }, async () => evidence, connectProvider)
    expect(resolved.ok).toBe(true)
    assertDatabaseHas('order_issues', { id: issueId, status: 'refund_reimbursed', stripe_refund_id: refundId })

    // Now cancel the Connect order and verify the remaining 600 card refund + remaining transfer/fee reversals settle
    const cancellation = await db.transaction(() => recordOrderCancellation(orderId!, operatorId!, null, 'kitchen'), sqliteWriteOptions())
    const refundCalls: number[] = []
    const failedRefund = {
      id: refundId, payment_intent: intentId, amount: refundCents, currency, status: 'failed' as const,
      failure_reason: 'expired_or_canceled_card' as const, metadata: { tipamiOrderIssue: issueUuid },
    }
    const intent = {
      id: intentId, amount: totalCents, amount_received: totalCents, currency, livemode: false, status: 'succeeded' as const,
      metadata: { orderId: String(orderId), orderUuid, tipamiConnectOrder: connectUuid },
      transfer_data: { destination, amount: totalCents }, latest_charge: chargeId, application_fee_amount: feeCents,
    }
    // With expired_or_canceled_card and 600 remaining, cancellation moves to review and evidence accounts for the 400 reimbursement
    const blockedProvider: OrderRefundProvider = {
      intent: async () => intent,
      cancel: async () => intent,
      refunds: async () => [failedRefund],
      connectFunds,
      refund: async () => { throw new Error('Should not retry expired card') },
    }
    await reconcileOrderCancellation(cancellation.id, 0, async () => blockedProvider)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'review' })
    expect(await readCancellationRefundEvidence(cancellation.id, async () => blockedProvider)).toEqual({
      state: 'verified', currency, capturedCents: totalCents, refundedCents: 0, reimbursedCents: refundCents,
      pendingCents: 0, retryableCents: 0, cardUnavailable: true, disputed: false,
    })

    // When the remaining 600 is recoverable (non-expired failure reason), cancellation refunds ONLY 600 and records remaining Connect reversal
    await db.updateTable('delivery_cancellations').set({ payment_state: 'pending' }).where('id', '=', cancellation.id).execute()
    const recoverableFailed = { ...failedRefund, failure_reason: undefined }
    const cancelProvider: OrderRefundProvider = {
      intent: async () => intent,
      cancel: async () => intent,
      refunds: async () => [recoverableFailed],
      connectFunds,
      refund: async (_intent, amount, cancellationUuid) => {
        refundCalls.push(amount)
        chargeRefunded = amount
        transferReversed = settledTotal
        feeRefunded = feeCents
        return {
          id: `re_conn_cancel_${currency}`, payment_intent: intentId, amount, currency, status: 'succeeded',
          metadata: { tipamiCancellationId: cancellationUuid },
        }
      },
    }
    await reconcileOrderCancellation(cancellation.id, 0, async () => cancelProvider)
    expect(refundCalls).toEqual([totalCents - refundCents])
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    const connectAfter = await orderConnectPayment(orderId!)
    expect(connectAfter?.reversed_at).toBeTruthy()
    // Original 320 reversal + remaining 480 reversal = full 800 merchant payout reversed (no double reversal)
    const payoutBalance = database.connection().query<{ total: number }, [number]>(
      'SELECT COALESCE(SUM(amount_cents), 0) AS total FROM ledger_entries WHERE order_id = ? AND party_type = \'business\' AND kind = \'payout\'',
    ).get(orderId!)
    expect(payoutBalance?.total).toBe(0)
  })

  test.each([
    { currency: 'usd', country: 'US', rate: 1 },
    { currency: 'eur', country: 'DE', rate: 1.08 },
  ])('resolves mixed-wallet $currency Connect failed card refund, preserves restored wallet grant, and balances cancellation', async ({ currency, country, rate }) => {
    const [marketId] = database.seed('markets', [factory.market({ slug: `mixed-reimb-${currency}`, currency })])
    const [businessId] = database.seed('businesses', [factory.business({ slug: `mixed-biz-${currency}`, market_id: marketId, is_partner: 1 })])
    const [accountId] = database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(), business_id: businessId, stripe_account_id: destination, country,
    }])
    const [customerId] = database.seed('customers', [{ name: 'Mixed Buyer', email: `mixed-${currency}@example.invalid`, avatar: '' }])
    const [operatorId] = database.seed('users', [{ name: 'Operator', email: `op-mixed-${currency}@example.invalid`, password: 'x' }])
    const orderUuid = crypto.randomUUID()
    const connectUuid = crypto.randomUUID()
    const issueUuid = crypto.randomUUID()
    const intentId = `pi_mixedreimb${currency}`
    const chargeId = `ch_mixedreimb${currency}`
    const transferId = `tr_mixedreimb${currency}`
    const refundId = `re_mixedreimb${currency}`
    const reversalId = `trr_mixedreimb${currency}`
    const paymentId = `py_mixedreimb${currency}`

    // Total 1000 = 600 card + 400 wallet credit; support refund = 700 (600 card + 100 wallet restored)
    const totalCents = 1000
    const cashCents = 600
    const walletUsedCents = 400
    const merchantCents = 800
    const platformCents = 200
    const approvedCents = 700
    const walletRestoredCents = 100
    const failedCardCents = 600
    const transferSourceCents = Math.round(merchantCents * rate)
    const reversalSourceCents = Math.round(approvedCents * rate)
    const settledCard = Math.round(failedCardCents * rate)

    const [orderId] = database.seed('orders', [{
      uuid: orderUuid, tracking_token: `mixed-reimb-${currency}`, business_id: businessId, customer_id: customerId,
      status: 'DELIVERED', order_type: 'PICKUP', total_amount: totalCents, checkout_wallet_cents: walletUsedCents, currency: currency.toUpperCase(),
    }])
    const [originalCreditId] = database.seed('store_credits', [{
      uuid: crypto.randomUUID(), customer_id: customerId, business_id: null, amount_cents: walletUsedCents, currency, reason: 'Original grant',
    }])
    const [allocationId] = database.seed('order_wallet_allocations', [{
      order_id: orderId, store_credit_id: originalCreditId, amount_cents: walletUsedCents, captured_at: Math.floor(Date.now() / 1000),
    }])
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, amount: cashCents, refund_amount: 0, status: 'succeeded',
      payment_provider: 'stripe', method: 'creditCard', transaction_id: intentId, currency: currency.toUpperCase(),
    }])
    const [planId] = database.seed('order_connect_payments', [{
      uuid: connectUuid, order_id: orderId, business_connect_account_id: accountId, stripe_account_id: destination,
      currency, total_cents: totalCents, cash_cents: cashCents, wallet_credit_cents: walletUsedCents,
      merchant_cents: merchantCents, platform_cents: platformCents, courier_cents: 0, tax_cents: 0,
      stripe_transfer_id: transferId, transfer_funding_cents: transferSourceCents, transfer_funding_currency: 'usd',
      transfer_fx_quote_id: currency === 'eur' ? 'fxq_mixedreimbeur' : null,
      transfer_fx_expires_at: currency === 'eur' ? Math.floor(Date.now() / 1000) + 3600 : null,
      transfer_started_at: Math.floor(Date.now() / 1000), transfer_state: 'settled',
    }])
    const [issueId] = database.seed('order_issues', [{
      uuid: issueUuid, order_id: orderId, customer_id: customerId, category: 'missing_item',
      status: 'refund_settlement_review', resolution_type: 'refund', requested_cents: approvedCents, approved_cents: approvedCents,
      tax_refund_cents: 0, fault_party: 'merchant', stripe_refund_id: refundId,
    }])
    const [restorationId] = database.seed('order_wallet_restorations', [{
      order_wallet_allocation_id: allocationId, order_issue_id: issueId, amount_cents: walletRestoredCents,
    }])
    database.seed('order_wallet_transfer_reversals', [{
      order_connect_payment_id: planId, order_issue_id: issueId, source_cents: reversalSourceCents,
      merchant_cents: approvedCents, wallet_cents: walletRestoredCents, stripe_refund_id: refundId,
      started_at: Math.floor(Date.now() / 1000),
    }])
    database.seed('ledger_entries', [
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'order_revenue', amount_cents: merchantCents, currency },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'platform', party_id: 0, kind: 'service_fee', amount_cents: platformCents, currency },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'platform', party_id: 0, kind: 'adjustment', amount_cents: -walletUsedCents, currency, description_key: 'checkout_wallet_funding', external_reference: `checkout-wallet:${orderId}` },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'payout', amount_cents: -merchantCents, currency, external_reference: transferId },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'payout', amount_cents: approvedCents, currency, external_reference: `support-connect-refund:${issueUuid}:${reversalId}` },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, kind: 'refund', amount_cents: -approvedCents, currency, external_reference: `support-refund:${issueUuid}:business` },
      { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'platform', party_id: 0, kind: 'refund', amount_cents: walletRestoredCents, currency, external_reference: `support-refund:${issueUuid}:wallet` },
    ])

    const balance = {
      id: `txn_mix_ret_${currency}`, type: 'refund_failure' as const, amount: settledCard, fee: 0, net: settledCard,
      currency: 'usd', exchange_rate: rate === 1 ? null : rate, status: 'available' as const, source: refundId,
    }
    const evidence = {
      id: refundId, status: 'failed' as const, amount: failedCardCents, currency, payment_intent: intentId,
      metadata: { tipamiOrderIssue: issueUuid },
      charge: {
        id: chargeId, amount_captured: cashCents, currency, paid: true, disputed: false, livemode: false,
        payment_intent: intentId, metadata: { orderId: String(orderId), orderUuid },
      },
      balance_transaction: { ...balance, id: `txn_mix_orig_${currency}`, type: 'refund' as const, amount: -settledCard, net: -settledCard },
      failure_balance_transaction: balance,
    }
    const group = walletTransferGroup(connectUuid)
    const reversals: WalletReversal[] = [{
      id: reversalId, transfer: transferId, amount: reversalSourceCents, currency: 'usd',
      source_refund: null, destination_payment_refund: `pyr_dest${currency}`,
      metadata: { tipamiOrderIssue: issueUuid },
      balance_transaction: { source: transferId, currency: 'usd', amount: reversalSourceCents, net: reversalSourceCents },
    }]
    const transfer: WalletTransfer = {
      id: transferId, livemode: false, destination, currency: 'usd', amount: transferSourceCents,
      amount_reversed: reversalSourceCents, reversed: false, transfer_group: group, destination_payment: paymentId,
      source_transaction: null, source_type: 'card',
      metadata: { tipamiConnectOrder: connectUuid },
    }
    const walletProvider: WalletReversalProvider = {
      list: async () => ({ data: [transfer], has_more: false }),
      recipientPayment: async (_account, id) => ({
        id, livemode: false, paid: true, amount: transferSourceCents, currency: 'usd',
        source_transfer: transferId,
        balance_transaction: { source: id, currency, net: merchantCents, exchange_rate: rate === 1 ? null : 1 / rate },
      }),
      reversals: async () => ({ data: reversals, has_more: false }),
      recipientRefund: async (_account, id) => {
        const isCancel = id === `pyr_destcancel${currency}`
        return {
          id, amount: isCancel ? transferSourceCents - reversalSourceCents : reversalSourceCents, currency: 'usd',
          charge: paymentId, status: 'succeeded',
          balance_transaction: { source: id, currency, net: -(isCancel ? merchantCents - approvedCents : approvedCents) },
        }
      },
      reverse: async (_tr, amount, key) => {
        const cancelRev: WalletReversal = {
          id: `trr_mixcancel${currency}`, transfer: transferId, amount, currency: 'usd',
          source_refund: null, destination_payment_refund: `pyr_destcancel${currency}`,
          metadata: { tipamiCancellationId: key },
          balance_transaction: { source: transferId, currency: 'usd', amount, net: amount },
        }
        reversals.push(cancelRev)
        transfer.amount_reversed += amount
        transfer.reversed = transfer.amount_reversed === transfer.amount
      },
    }

    // Before resolution, buyer has 100 restored wallet balance
    expect(await walletCreditBalance([customerId!], currency)).toBe(walletRestoredCents)

    const resolved = await resolveSupportRefundSettlement(issueId!, operatorId!, {
      method: 'wallet_credit', expectedAmountCents: failedCardCents,
    }, async () => evidence, undefined, async () => walletProvider)
    expect(resolved.ok).toBe(true)

    // Original wallet restoration is untouched; separate 600 wallet credit was added (total 700 available)
    assertDatabaseHas('order_wallet_restorations', { id: restorationId, amount_cents: walletRestoredCents })
    expect(await walletCreditBalance([customerId!], currency)).toBe(walletRestoredCents + failedCardCents)

    // Cancel the mixed-wallet order after resolution:
    // Entire 600 card charge was already reimbursed -> Stripe refund is NOT called again!
    // Original 400 wallet allocation is released (total wallet = 400 original + 600 reimbursement = 1000).
    const cancellation = await db.transaction(() => recordOrderCancellation(orderId!, operatorId!, null, 'kitchen'), sqliteWriteOptions())
    expect(await walletCreditBalance([customerId!], currency)).toBe(walletUsedCents + failedCardCents)

    let stripeRefundCalled = false
    const cancelProvider: OrderRefundProvider = {
      intent: async () => ({
        id: intentId, amount: cashCents, amount_received: cashCents, currency, livemode: false, status: 'succeeded',
        metadata: { orderId: String(orderId), orderUuid, tipamiConnectOrder: connectUuid },
        transfer_data: null, latest_charge: chargeId, application_fee_amount: null, transfer_group: group,
      }),
      cancel: async () => { throw new Error('Should not cancel') },
      refunds: async () => [{
        id: refundId, payment_intent: intentId, amount: failedCardCents, currency, status: 'failed',
        failure_reason: 'expired_or_canceled_card', metadata: { tipamiOrderIssue: issueUuid },
      }],
      refund: async () => { stripeRefundCalled = true; throw new Error('Must not double-refund card') },
    }
    await reconcileOrderCancellation(cancellation.id, 0, async () => cancelProvider, async () => walletProvider)
    await reconcileOrderCancellation(cancellation.id, 1, async () => cancelProvider, async () => walletProvider)
    expect(stripeRefundCalled).toBe(false)
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    expect(transfer.reversed).toBe(true)

    // Buyer issues API returns verified reimbursement alongside preserved wallet restoration
    const [buyerUserId] = database.seed('users', [{ name: 'Mixed Buyer User', email: `mixed-buyer-${currency}@example.invalid`, password: 'x' }])
    database.connection().query('UPDATE customers SET user_id = ? WHERE id = ?').run(buyerUserId!, customerId!)
    const buyerIssues = await listOrderIssues(`mixed-reimb-${currency}`, { visitorToken: null, userId: buyerUserId! })
    expect(buyerIssues.ok).toBe(true)
    if (buyerIssues.ok) {
      expect(buyerIssues.issues).toMatchObject([{
        id: issueId, status: 'refund_reimbursed', walletRestoredCents,
        reimbursement: { method: 'wallet_credit', amountCents: failedCardCents, currency },
      }])
    }
  })

  test.each([
    { mode: 'direct' as const },
    { mode: 'connect' as const },
  ])('gates SEPA Direct Debit to advance EUR orders and holds $mode fulfilment across mandate, processing, failure, and success', async ({ mode }) => {
    const { env } = await import('@stacksjs/env')
    const previousSepaConfig = env.TIPAMI_STRIPE_EUR_SEPA_CHECKOUT_CONFIGURATION
    env.TIPAMI_STRIPE_EUR_SEPA_CHECKOUT_CONFIGURATION = 'pmc_tipami_sepa_sandbox'
    // Business days are counted from today, so today is fixed: a Monday with
    // the Christmas holidays inside the two-week advance window.
    setSystemTime(new Date('2026-12-14T10:00:00Z'))

    try {
      const [marketId] = database.seed('markets', [factory.market({ slug: `sepa-${mode}`, currency: 'eur', timezone: 'Europe/Berlin' })])
      const [businessId] = database.seed('businesses', [factory.business({
        slug: `sepa-kitchen-${mode}`, market_id: marketId, is_partner: 1, prep_time_minutes: 20,
      })])
      const [customerId] = database.seed('customers', [{ name: 'SEPA Buyer', email: `sepa-${mode}@example.invalid`, avatar: '' }])
      const [userId] = database.seed('users', [{ name: 'SEPA Buyer', email: `sepa-user-${mode}@example.invalid`, password: 'x' }])
      database.connection().query('UPDATE customers SET user_id = ? WHERE id = ?').run(userId!, customerId!)
      const buyer = { visitorToken: '', userId: userId! }

      // Use the full advance window so the fixture also spans bank holidays.
      const advanceSlot = new Date(Date.now() + 14 * 86_400_000)
      advanceSlot.setUTCMinutes(0, 0, 0)
      const shortSlot = new Date(Date.now() + 2 * 86_400_000)
      shortSlot.setUTCMinutes(0, 0, 0)
      const orderUuid = crypto.randomUUID()
      const connectUuid = crypto.randomUUID()
      const totalCents = 1490
      const merchantCents = 1200
      const feeCents = totalCents - merchantCents

      const [orderId] = database.seed('orders', [{
        uuid: orderUuid, tracking_token: `sepa-track-${mode}`, business_id: businessId, customer_id: customerId,
        status: 'PENDING', order_type: 'PICKUP', total_amount: totalCents, currency: 'EUR',
        requires_checkout_payment: 1, checkout_wallet_cents: 0, scheduled_for: advanceSlot.toISOString(),
      }])
      if (mode === 'connect') {
        const [accountId] = database.seed('business_connect_accounts', [{
          uuid: crypto.randomUUID(), business_id: businessId, stripe_account_id: destination, country: 'DE',
        }])
        database.seed('order_connect_payments', [{
          uuid: connectUuid, order_id: orderId, business_connect_account_id: accountId, stripe_account_id: destination,
          currency: 'eur', total_cents: totalCents, cash_cents: totalCents, wallet_credit_cents: 0,
          merchant_cents: merchantCents, platform_cents: 190, courier_cents: 0, tax_cents: 100,
        }])
      }

      // Eligibility guard: advance EUR passes, short-lead EUR fails, mixed-wallet fails, USD fails
      expect(isOrderSepaEligible({ currency: 'EUR', checkout_wallet_cents: 0, order_type: 'PICKUP', scheduled_for: advanceSlot.toISOString() }, undefined)).toBe(true)
      expect(isOrderSepaEligible({ currency: 'EUR', checkout_wallet_cents: 0, order_type: 'PICKUP', scheduled_for: shortSlot.toISOString() }, undefined)).toBe(false)
      expect(isOrderSepaEligible({ currency: 'EUR', checkout_wallet_cents: 200, order_type: 'PICKUP', scheduled_for: advanceSlot.toISOString() }, undefined)).toBe(false)
      expect(isOrderSepaEligible({ currency: 'USD', checkout_wallet_cents: 0, order_type: 'PICKUP', scheduled_for: advanceSlot.toISOString() }, undefined)).toBe(false)

      const intentId = `pi_sepa${mode}123`
      const chargeId = `ch_sepa${mode}123`
      const transferId = `tr_sepa${mode}123`
      const feeId = `fee_sepa${mode}123`
      const intent: any = {
        id: intentId, livemode: false, amount: totalCents, amount_received: 0, currency: 'eur',
        status: 'requires_payment_method', client_secret: `${intentId}_secret_test`,
        payment_method_types: ['card', 'link', 'ideal', 'sepa_debit'],
        metadata: { orderId: String(orderId), orderUuid, ...(mode === 'connect' ? { tipamiConnectOrder: connectUuid } : {}) },
        ...(mode === 'connect' ? {
          transfer_data: { destination, amount: totalCents },
          application_fee_amount: feeCents,
          latest_charge: chargeId,
        } : {}),
      }
      const excludedCalls: string[][] = []
      const createOpts: Array<{ sepaEligible?: boolean } | undefined> = []
      const provider: CheckoutProvider = {
        publishableKey: 'pk_test_sepa',
        create: async (_order, _plan, options) => {
          createOpts.push(options)
          return intent
        },
        retrieve: async () => intent,
        excludeMethods: async (_id, methods) => {
          excludedCalls.push(methods)
          intent.payment_method_types = intent.payment_method_types.filter((m: string) => !methods.includes(m))
          return intent
        },
        destinationReady: async () => true,
        connectFunds: async () => ({
          charge: {
            id: chargeId, livemode: false, payment_intent: intentId, currency: 'eur', amount: totalCents, amount_captured: totalCents,
            amount_refunded: 0, paid: true, captured: true, transfer_data: { destination, amount: totalCents },
            transfer: transferId, application_fee: feeId, application_fee_amount: feeCents,
          },
          transfer: {
            id: transferId, livemode: false, destination, source_transaction: chargeId, currency: 'eur',
            amount: totalCents, reversed: false, amount_reversed: 0,
          },
          fee: {
            id: feeId, livemode: false, account: destination, currency: 'eur', amount: feeCents, amount_refunded: 0,
            originating_transaction: chargeId, charge: chargeId, refunded: false,
          },
        }),
      }
      const load = async () => provider

      // 1. Mandate phase: advance EUR order keeps sepa_debit and advertises sepaDebit: true
      const setup = await preparePayment(orderId!, buyer, load)
      expect(setup).toMatchObject({ configured: true, sepaDebit: true, clientSecret: intent.client_secret })
      expect(createOpts).toEqual([{ sepaEligible: true }])
      expect(excludedCalls).toEqual([])

      // 2. Processing phase: buyer submits SEPA mandate -> intent moves to processing
      intent.status = 'processing'
      // An offered method does not tell us which method the buyer actually used.
      for (const method of [null, 'pm_unexpanded', { type: 'card' }, { type: 'ideal' }]) {
        intent.payment_method = method
        expect(await confirmPayment(intentId, buyer, load)).toEqual({ ok: true, processing: true })
        const pending = await preparePayment(orderId!, buyer, load)
        expect(pending).toMatchObject({ configured: false, processing: true })
        expect(pending?.sepaDebit).toBeUndefined()
        expect(pending?.reason).not.toContain('SEPA')
      }
      intent.payment_method = { type: 'sepa_debit' }
      expect(await confirmPayment(intentId, buyer, load)).toEqual({ ok: true, processing: true, sepaDebit: true })
      assertDatabaseHas('payments', { order_id: orderId, status: 'processing', transaction_id: intentId, provider_captured_at: null })

      // Reopening checkout while SEPA is processing shows processing state and blocks double-pay
      expect(await preparePayment(orderId!, buyer, load)).toMatchObject({ configured: false, processing: true, sepaDebit: true })
      const orderRow = await db.selectFrom('orders').where('id', '=', orderId!).selectAll().executeTakeFirstOrThrow()
      expect((await resumableOrderPayments([orderRow as Record<string, unknown>])).has(orderId!)).toBe(true)

      // The half hour to pay is long over, but the buyer did pay: a clearing debit is watched, never cancelled.
      const passed = Date.now() - 60_000
      const settle = (id: string, meta: Parameters<typeof settleOrderPaymentEvent>[1]) => settleOrderPaymentEvent(id, meta, load)
      await db.updateTable('orders').set({ requires_checkout_payment: 1, checkout_wallet_expires_at: passed }).where('id', '=', orderId!).execute()
      // Even when word of it never arrived here: Stripe is asked before anything is closed.
      await db.updateTable('payments').set({ status: 'pending' }).where('order_id', '=', orderId!).execute()
      expect(await expireWalletCheckout(orderId!, Date.now(), settle)).toBe(false)
      assertDatabaseHas('payments', { order_id: orderId, status: 'processing' })
      assertDatabaseHas('orders', { id: orderId, status: 'PENDING' })
      const late = { ...orderRow, checkout_wallet_expires_at: passed } as Record<string, unknown>
      expect((await resumableOrderPayments([late])).has(orderId!)).toBe(true)
      expect(await preparePayment(orderId!, buyer, load)).toMatchObject({ processing: true, sepaDebit: true })

      // Fulfilment hold: even once the prep window arrives, kitchen CANNOT start preparing while SEPA is processing
      const prepMoment = new Date(advanceSlot.valueOf() - 10 * 60_000)
      const boardWhileProcessing = await boardFor(`sepa-kitchen-${mode}`, prepMoment)
      expect(boardWhileProcessing?.active.find(o => o.id === orderId)?.awaitingPayment).toBe(true)
      expect(await advanceOrder(orderId!, 'PROCESSING', null, prepMoment)).toMatchObject({ ok: false })
      assertDatabaseHas('orders', { id: orderId, status: 'PENDING' })

      // 3. Asynchronous failure phase: payment_intent.payment_failed moves intent back to requires_payment_method
      const { stripe } = await import('@stacksjs/payments')
      const sendWebhook = async (type: string) => {
        const payload = JSON.stringify({ id: `evt_${type}_${mode}`, type, livemode: false, data: { object: intent } })
        const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
        return await receiveOrderPaymentWebhook(new Request('https://tipami.example.invalid/api/payment/order-webhook', {
          method: 'POST', body: payload, headers: { 'stripe-signature': signature },
        }), (id, meta) => settleOrderPaymentEvent(id, meta, load))
      }

      intent.status = 'requires_payment_method'
      intent.last_payment_error = { code: 'sepa_debit_failed', payment_method: { type: 'sepa_debit' } }
      expect((await sendWebhook('payment_intent.payment_failed')).status).toBe(200)
      assertDatabaseHas('payments', { order_id: orderId, status: 'pending', transaction_id: intentId, provider_captured_at: null })
      expect(await advanceOrder(orderId!, 'PROCESSING', null, prepMoment)).toMatchObject({ ok: false })
      expect((await resumableOrderPayments([orderRow as Record<string, unknown>])).has(orderId!)).toBe(true)
      // The bank refused it days later, so the buyer gets a day to pay another way.
      const reopened = await db.selectFrom('orders').where('id', '=', orderId!).select('checkout_wallet_expires_at').executeTakeFirstOrThrow()
      expect(Number(reopened.checkout_wallet_expires_at) - Date.now()).toBeGreaterThan(23 * 3600_000)

      // Buyer sees bankFailed alert and can retry; if lead time has now shrunk below 6 business days, sepa_debit is excluded automatically
      const retrySetup = await preparePayment(orderId!, buyer, load)
      expect(retrySetup).toMatchObject({ configured: true, bankFailed: true, sepaDebit: true })

      await db.updateTable('orders').set({ scheduled_for: shortSlot.toISOString() }).where('id', '=', orderId!).execute()
      const narrowedRetry = await preparePayment(orderId!, buyer, load)
      expect(narrowedRetry).toMatchObject({ configured: true, bankFailed: true })
      expect(narrowedRetry?.sepaDebit).toBeUndefined()
      expect(excludedCalls).toEqual([['sepa_debit']])
      await db.updateTable('orders').set({ scheduled_for: advanceSlot.toISOString() }).where('id', '=', orderId!).execute()

      // 4. Success phase: payment_intent.processing -> payment_intent.succeeded releases kitchen fulfilment hold
      intent.last_payment_error = null
      intent.status = 'processing'
      expect((await sendWebhook('payment_intent.processing')).status).toBe(200)
      assertDatabaseHas('payments', { order_id: orderId, status: 'processing', provider_captured_at: null })

      intent.status = 'succeeded'
      intent.amount_received = totalCents
      expect((await sendWebhook('payment_intent.succeeded')).status).toBe(200)
      assertDatabaseHas('payments', { order_id: orderId, status: 'succeeded', transaction_id: intentId })

      const boardAfterSuccess = await boardFor(`sepa-kitchen-${mode}`, prepMoment)
      expect(boardAfterSuccess?.active.find(o => o.id === orderId)?.awaitingPayment).toBe(false)
      expect(await advanceOrder(orderId!, 'PROCESSING', null, prepMoment)).toMatchObject({ ok: true, status: 'PROCESSING' })
      assertDatabaseHas('orders', { id: orderId, status: 'PROCESSING' })
    }
    finally {
      env.TIPAMI_STRIPE_EUR_SEPA_CHECKOUT_CONFIGURATION = previousSepaConfig
      setSystemTime()
    }
  })

  test('requires a Stripe signature and ignores live and connected-account events', async () => {
    const { stripe } = await import('@stacksjs/payments')
    let calls = 0
    const settle = async (intent: string) => {
      expect(intent).toBe('pi_connected123')
      calls++
      return calls > 1
    }
    const endpoint = 'https://tipami.example.invalid/api/payment/order-webhook'
    const deliver = async (fields: { livemode: boolean, account?: string }, sign: boolean) => {
      const payload = JSON.stringify({
        id: 'evt_connected123', type: 'payment_intent.succeeded', data: { object: { id: 'pi_connected123', metadata: {} } },
        ...fields,
      })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
      const request = new Request(endpoint, { method: 'POST', body: payload,
        headers: { 'stripe-signature': sign ? signature : 'invalid' } })
      return (await receiveOrderPaymentWebhook(request, settle)).status
    }

    expect(await deliver({ livemode: false }, false)).toBe(400)
    expect(await deliver({ livemode: true }, true)).toBe(200)
    expect(await deliver({ livemode: false, account: destination }, true)).toBe(200)
    expect(calls).toBe(0)
    expect(await deliver({ livemode: false }, true)).toBe(503)
    expect(await deliver({ livemode: false }, true)).toBe(200)
  })

  test.each(['refund.updated', 'charge.refund.updated'] as const)(
    'reopens a confirmed support refund via %s (failed) and completes verified reimbursement (#105/#114)',
    async (eventType) => {
      const [marketId] = database.seed('markets', [factory.market({ slug: `late-${eventType.replaceAll('.', '-')}`, currency: 'usd' })])
      const [businessId] = database.seed('businesses', [factory.business({ slug: `late-biz-${eventType.replaceAll('.', '-')}`, market_id: marketId, is_partner: 1 })])
      const [customerId] = database.seed('customers', [{ name: 'Late Buyer', email: `late-${eventType}@example.invalid`, avatar: '' }])
      const [operatorId] = database.seed('users', [{ name: 'Operator', email: `op-late-${eventType}@example.invalid`, password: 'x' }])
      const orderUuid = crypto.randomUUID()
      const issueUuid = crypto.randomUUID()
      const intentId = `pi_lateupdate${eventType.length}`
      const chargeId = `ch_lateupdate${eventType.length}`
      const refundId = `re_lateupdate${eventType.length}`
      const [orderId] = database.seed('orders', [{
        uuid: orderUuid, business_id: businessId, customer_id: customerId, status: 'DELIVERED', order_type: 'PICKUP',
        total_amount: 1500, currency: 'USD', tracking_token: `late-${eventType}`,
      }])
      database.seed('payments', [{
        uuid: crypto.randomUUID(), order_id: orderId, transaction_id: intentId, payment_provider: 'stripe',
        method: 'creditCard', amount: 1500, currency: 'USD', status: 'succeeded',
      }])
      const [issueId] = database.seed('order_issues', [{
        uuid: issueUuid, order_id: orderId, customer_id: customerId, category: 'missing_item', status: 'refunded',
        resolution_type: 'refund', approved_cents: 500, requested_cents: 500, tax_refund_cents: 33, fault_party: 'merchant',
        stripe_refund_id: refundId, resolved_at: new Date().toISOString(),
      }])
      database.seed('ledger_entries', [
        { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, amount_cents: -467, currency: 'usd', kind: 'refund', external_reference: `support-refund:${issueUuid}:business` },
        { uuid: crypto.randomUUID(), order_id: orderId, party_type: 'tax', party_id: 0, amount_cents: -33, currency: 'usd', kind: 'refund', external_reference: `support-refund:${issueUuid}:tax` },
      ])
      const [cancellationId] = database.seed('delivery_cancellations', [{
        uuid: crypto.randomUUID(), order_id: orderId, source: 'kitchen', payment_state: 'refunded',
      }])

      const { stripe } = await import('@stacksjs/payments')
      const payload = JSON.stringify({
        id: `evt_${eventType.replaceAll('.', '_')}`, type: eventType, livemode: false,
        data: { object: { id: refundId, payment_intent: intentId, amount: 500, currency: 'usd', status: 'failed', metadata: { tipamiOrderIssue: issueUuid } } },
      })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
      const webhookRes = await receiveOrderPaymentWebhook(new Request('https://tipami.example.invalid/api/payment/order-webhook', {
        method: 'POST', body: payload, headers: { 'stripe-signature': signature },
      }))
      expect(webhookRes.status).toBe(200)
      assertDatabaseHas('order_issues', { id: issueId, status: 'refund_settlement_review' })
      assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'review' })

      const evidence = {
        id: refundId, status: 'failed' as const, amount: 500, currency: 'usd', payment_intent: intentId,
        metadata: { tipamiOrderIssue: issueUuid },
        charge: { id: chargeId, amount_captured: 1500, currency: 'usd', paid: true, disputed: false, livemode: false, payment_intent: intentId, metadata: { orderId: String(orderId), orderUuid } },
        balance_transaction: { id: `txn_orig_${eventType.length}`, type: 'refund' as const, amount: -500, fee: 0, net: -500, currency: 'usd', exchange_rate: null, status: 'available' as const, source: refundId },
        failure_balance_transaction: { id: `txn_fail_${eventType.length}`, type: 'refund_failure' as const, amount: 500, fee: 0, net: 500, currency: 'usd', exchange_rate: null, status: 'available' as const, source: refundId },
      }
      const resolved = await resolveSupportRefundSettlement(
        issueId!,
        operatorId!,
        { method: 'wallet_credit', expectedAmountCents: 500, note: 'Reimbursed after late refund.updated failure' },
        async () => evidence,
      )
      expect(resolved.ok).toBe(true)
      assertDatabaseHas('order_issues', { id: issueId, status: 'refund_reimbursed' })
      assertDatabaseHas('store_credits', { customer_id: customerId, amount_cents: 500, currency: 'usd' })
    },
  )

  test('re-enqueues review support and cancellation refunds when refund.updated reports succeeded without mutating ledgers directly', async () => {
    const [marketId] = database.seed('markets', [factory.market({ slug: 'settled-webhook', currency: 'eur' })])
    const [businessId] = database.seed('businesses', [factory.business({ slug: 'settled-webhook-biz', market_id: marketId, is_partner: 1 })])
    const [customerId] = database.seed('customers', [{ name: 'Settled Buyer', email: 'settled-wh@example.invalid', avatar: '' }])
    const intentId = 'pi_settledwh123'
    const issueUuid = crypto.randomUUID()
    const cancelUuid = crypto.randomUUID()
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'CANCELLED', order_type: 'PICKUP',
      total_amount: 1200, currency: 'EUR', tracking_token: 'settled-wh',
    }])
    if (!orderId)
      throw new Error('Missing settled order')
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, transaction_id: intentId, payment_provider: 'stripe',
      method: 'creditCard', amount: 1200, currency: 'EUR', status: 'succeeded',
    }])
    const [issueId] = database.seed('order_issues', [{
      uuid: issueUuid, order_id: orderId, customer_id: customerId, category: 'missing_item', status: 'refund_review',
      resolution_type: 'refund', approved_cents: 400, requested_cents: 400, fault_party: 'merchant',
    }])
    const [cancellationId] = database.seed('delivery_cancellations', [{
      uuid: cancelUuid, order_id: orderId, source: 'kitchen', payment_state: 'review',
    }])

    const { stripe } = await import('@stacksjs/payments')
    const deliver = async (refund: Record<string, unknown>) => {
      const payload = JSON.stringify({ id: `evt_${crypto.randomUUID().slice(0, 8)}`, type: 'refund.updated', livemode: false, data: { object: refund } })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
      return await receiveOrderPaymentWebhook(new Request('https://tipami.example.invalid/api/payment/order-webhook', {
        method: 'POST', body: payload, headers: { 'stripe-signature': signature },
      }))
    }

    // Mismatched amount or currency is ignored.
    expect((await deliver({ id: 're_badamt1', payment_intent: intentId, amount: 401, currency: 'eur', status: 'succeeded', metadata: { tipamiOrderIssue: issueUuid } })).status).toBe(200)
    expect((await deliver({ id: 're_badcur1', payment_intent: intentId, amount: 400, currency: 'usd', status: 'succeeded', metadata: { tipamiOrderIssue: issueUuid } })).status).toBe(200)
    assertDatabaseHas('order_issues', { id: issueId, status: 'refund_review' })

    // Matching succeeded webhook re-enqueues reconciliation without directly writing ledger entries.
    expect((await deliver({ id: 're_okissue1', payment_intent: intentId, amount: 400, currency: 'eur', status: 'succeeded', metadata: { tipamiOrderIssue: issueUuid } })).status).toBe(200)
    assertDatabaseHas('order_issues', { id: issueId, status: 'refund_processing' })
    expect(database.connection().query('SELECT COUNT(*) AS n FROM ledger_entries WHERE order_id = ?').get(orderId)).toEqual({ n: 0 })

    expect((await deliver({ id: 're_excess1', payment_intent: intentId, amount: 1201, currency: 'eur', status: 'succeeded', metadata: { tipamiCancellationId: cancelUuid } })).status).toBe(200)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'review' })
    expect((await deliver({ id: 're_okcancel1', payment_intent: intentId, amount: 800, currency: 'eur', status: 'succeeded', metadata: { tipamiCancellationId: cancelUuid } })).status).toBe(200)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'pending' })
  })
})
