import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import type { OrderRefundProvider } from '../../app/Actions/Order/refund'
import type { CheckoutProvider } from '../../app/Actions/Payment/checkout'
import type { ReadConnectFunds } from '../../app/Actions/Payment/order-connect'
import { recordOrderCancellation } from '../../app/Actions/Order/cancel'
import { placeOrder } from '../../app/Actions/Order/place'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import {
  confirmPayment,
  connectCheckoutMethods,
  isOrderSepaEligible,
  isOrderWeroEligible,
  preparePayment,
  settleOrderPaymentEvent,
} from '../../app/Actions/Payment/checkout'
import { destinationEligibility } from '../../app/Actions/Payment/merchant-connect'
import {
  claimConnectIntent,
  connectFee,
  connectIntentMatches,
  orderConnectPayment,
  usesConnectedSettlement,
  verifyConnectFunds,
} from '../../app/Actions/Payment/order-connect'
import { receiveOrderPaymentWebhook } from '../../app/Actions/Payment/order-webhook'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

describe('Wero settlement merchant eligibility & configuration (#318)', () => {
  test('selects the dedicated Wero configuration only for eligible EUR destination payments', () => {
    const euroConfig = 'pmc_eurFixture'
    const sepaConfig = 'pmc_sepaFixture'
    const weroConfig = 'pmc_weroFixture'
    const card = { allowed_payment_method_types: ['card'] }

    expect(connectCheckoutMethods('EUR', true, euroConfig, sepaConfig, false, weroConfig, true)).toEqual({
      payment_method_configuration: weroConfig,
    })
    expect(connectCheckoutMethods('EUR', true, undefined, undefined, false, weroConfig, true)).toEqual({
      payment_method_configuration: weroConfig,
    })
    // Ineligible merchant falls back to regular EUR configuration (or card if unset).
    expect(connectCheckoutMethods('EUR', true, euroConfig, sepaConfig, false, weroConfig, false)).toEqual({
      payment_method_configuration: euroConfig,
    })
    // Non-EUR and non-destination orders never receive Wero.
    expect(connectCheckoutMethods('USD', true, euroConfig, sepaConfig, false, weroConfig, true)).toEqual(card)
    expect(connectCheckoutMethods('EUR', false, euroConfig, sepaConfig, false, weroConfig, true)).toEqual(card)
  })

  test('isOrderWeroEligible enforces currency, tender, order type, destination plan, and persists settlement across retries', () => {
    const baseOrder = { currency: 'EUR', checkout_wallet_cents: 0, order_type: 'PICKUP' as const }
    const basePlan = {
      id: 1,
      uuid: 'plan-uuid-1',
      order_id: 1,
      business_connect_account_id: 1,
      stripe_account_id: 'acct_deWero001',
      currency: 'eur',
      total_cents: 2000,
      cash_cents: 2000,
      wallet_credit_cents: 0,
      merchant_cents: 1600,
      platform_cents: 200,
      courier_cents: 0,
      tax_cents: 200,
      settlement_merchant: null as 'platform' | 'connected' | null,
      intent_started_at: null,
      stripe_charge_id: null,
      stripe_transfer_id: null,
      stripe_fee_id: null,
      reversed_at: null,
      transfer_state: null,
      transfer_requested_at: null,
      created_at: null,
      updated_at: null,
    }

    expect(isOrderWeroEligible(baseOrder, basePlan, true, 'pmc_weroFixture')).toBe(true)
    expect(isOrderWeroEligible(baseOrder, basePlan, false, 'pmc_weroFixture')).toBe(false)
    expect(isOrderWeroEligible(baseOrder, basePlan, true, '')).toBe(false)
    expect(isOrderWeroEligible({ ...baseOrder, currency: 'USD' }, basePlan, true, 'pmc_weroFixture')).toBe(false)
    expect(isOrderWeroEligible({ ...baseOrder, checkout_wallet_cents: 200 }, basePlan, true, 'pmc_weroFixture')).toBe(false)
    expect(isOrderWeroEligible({ ...baseOrder, order_type: 'DINE_IN' }, basePlan, true, 'pmc_weroFixture')).toBe(false)
    expect(isOrderWeroEligible(baseOrder, undefined, true, 'pmc_weroFixture')).toBe(false)

    // Pre-migration claims always used the platform, even if the merchant opts in later.
    expect(isOrderWeroEligible(baseOrder, { ...basePlan, intent_started_at: 1_790_000_000 }, true, 'pmc_new')).toBe(false)

    // Once settlement_merchant is persisted, retries honor the persisted decision even if flags/config change.
    expect(isOrderWeroEligible(baseOrder, { ...basePlan, settlement_merchant: 'connected' }, false, '')).toBe(true)
    expect(isOrderWeroEligible(baseOrder, { ...basePlan, settlement_merchant: 'platform' }, true, 'pmc_weroFixture')).toBe(false)

    // Connected-settled plans are never eligible for platform-settled SEPA Direct Debit.
    const futureSlot = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString()
    expect(isOrderSepaEligible({ ...baseOrder, scheduled_for: futureSlot }, { ...basePlan, settlement_merchant: 'connected' }, new Date(), 'pmc_sepaFixture')).toBe(false)
    expect(isOrderSepaEligible({ ...baseOrder, scheduled_for: futureSlot }, { ...basePlan, settlement_merchant: 'platform' }, new Date(), 'pmc_sepaFixture')).toBe(true)
  })

  test('destinationEligibility requires DE partner, explicit opt-in, ready Connect account, and active card_payments', async () => {
    const [deMarket] = database.seed('markets', [factory.market({ slug: 'nordrhein-westfalen', currency: 'eur', country_code: 'DE', timezone: 'Europe/Berlin' })])
    const [usMarket] = database.seed('markets', [factory.market({ slug: 'los-angeles', currency: 'usd', country_code: 'US' })])
    const deBizUuid = crypto.randomUUID()
    const deOptOutBizUuid = crypto.randomUUID()
    const usBizUuid = crypto.randomUUID()
    const [deBiz] = database.seed('businesses', [factory.business({ uuid: deBizUuid, slug: 'de-wero-biz', market_id: deMarket, is_partner: 1 })])
    const [deOptOutBiz] = database.seed('businesses', [factory.business({ uuid: deOptOutBizUuid, slug: 'de-optout-biz', market_id: deMarket, is_partner: 1 })])
    const [usBiz] = database.seed('businesses', [factory.business({ uuid: usBizUuid, slug: 'us-wero-biz', market_id: usMarket, is_partner: 1 })])

    const deAssocUuid = crypto.randomUUID()
    const deOptOutAssocUuid = crypto.randomUUID()
    const usAssocUuid = crypto.randomUUID()
    const [deAccountId] = database.seed('business_connect_accounts', [{
      uuid: deAssocUuid,
      business_id: deBiz,
      country: 'DE',
      stripe_account_id: 'acct_deWeroEligible',
      wero_settlement_enabled: 1,
    }])
    const [deOptOutAccountId] = database.seed('business_connect_accounts', [{
      uuid: deOptOutAssocUuid,
      business_id: deOptOutBiz,
      country: 'DE',
      stripe_account_id: 'acct_deWeroOptOut',
      wero_settlement_enabled: 0,
    }])
    const [usAccountId] = database.seed('business_connect_accounts', [{
      uuid: usAssocUuid,
      business_id: usBiz,
      country: 'US',
      stripe_account_id: 'acct_usWeroIneligible',
      wero_settlement_enabled: 1,
    }])

    const readyAccount = (
      id: string,
      businessUuid: string,
      assocUuid: string,
      country: 'DE' | 'US',
      cardStatus: 'active' | 'pending' = 'active',
    ) => ({
      id,
      livemode: false,
      closed: false,
      identity: { country },
      metadata: { tipamiBusiness: businessUuid, tipamiConnect: assocUuid },
      configuration: {
        recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active' } } } },
        merchant: { capabilities: { card_payments: { status: cardStatus } } },
      },
    })

    const mockProvider = (account: Record<string, unknown>) => async () => ({
      create: async () => account,
      retrieve: async () => account,
      onboardingLink: async () => ({ url: 'https://connect.stripe.invalid/onboarding' }),
    })

    // Eligible German merchant with explicit opt-in and active merchant capability.
    expect(await destinationEligibility(
      deBiz!,
      deAccountId!,
      'acct_deWeroEligible',
      mockProvider(readyAccount('acct_deWeroEligible', deBizUuid, deAssocUuid, 'DE', 'active')) as never,
    )).toEqual({ ready: true, weroEligible: true })

    // German merchant without active merchant card_payments is neither ready nor Wero-eligible.
    expect(await destinationEligibility(
      deBiz!,
      deAccountId!,
      'acct_deWeroEligible',
      mockProvider(readyAccount('acct_deWeroEligible', deBizUuid, deAssocUuid, 'DE', 'pending')) as never,
    )).toEqual({ ready: false, weroEligible: false })

    // German merchant without explicit opt-in is ready for platform settlement, not Wero.
    expect(await destinationEligibility(
      deOptOutBiz!,
      deOptOutAccountId!,
      'acct_deWeroOptOut',
      mockProvider(readyAccount('acct_deWeroOptOut', deOptOutBizUuid, deOptOutAssocUuid, 'DE', 'active')) as never,
    )).toEqual({ ready: true, weroEligible: false })

    // US merchant is never Wero-eligible even if opted in.
    expect(await destinationEligibility(
      usBiz!,
      usAccountId!,
      'acct_usWeroIneligible',
      mockProvider(readyAccount('acct_usWeroIneligible', usBizUuid, usAssocUuid, 'US', 'active')) as never,
    )).toEqual({ ready: true, weroEligible: false })
  })
})

describe('Wero connected-settlement checkout, retry, reconciliation, and cancellation (#318)', () => {
  const destination = 'acct_deWeroSettlement1'
  const webhookSecret = 'whsec_weroSettlementFixture'
  const originalStripe = config.payment.stripe
  const previousConnect = env.TIPAMI_STRIPE_CONNECT_ENABLED
  const previousWeroConfig = env.TIPAMI_STRIPE_EUR_WERO_CHECKOUT_CONFIGURATION
  const previousWebhook = process.env.STRIPE_ORDER_WEBHOOK_SECRET

  beforeEach(() => {
    config.payment.stripe = {
      ...originalStripe,
      secretKey: 'sk_test_weroFixture',
      publishableKey: 'pk_test_weroFixture',
    }
    env.TIPAMI_STRIPE_CONNECT_ENABLED = true
    env.TIPAMI_STRIPE_EUR_WERO_CHECKOUT_CONFIGURATION = 'pmc_weroSandboxFixture'
    process.env.STRIPE_ORDER_WEBHOOK_SECRET = webhookSecret
  })

  afterEach(() => {
    config.payment.stripe = originalStripe
    env.TIPAMI_STRIPE_CONNECT_ENABLED = previousConnect
    env.TIPAMI_STRIPE_EUR_WERO_CHECKOUT_CONFIGURATION = previousWeroConfig
    if (previousWebhook === undefined)
      delete process.env.STRIPE_ORDER_WEBHOOK_SECRET
    else
      process.env.STRIPE_ORDER_WEBHOOK_SECRET = previousWebhook
  })

  async function seedGermanPartnerOrder(slug: string, weroOptIn: boolean, accountId = destination) {
    const existingMarket = await db.selectFrom('markets').where('slug', '=', 'nordrhein-westfalen').select('id').executeTakeFirst()
    const marketId = existingMarket?.id
      ?? database.seed('markets', [factory.market({ slug: 'nordrhein-westfalen', currency: 'eur', country_code: 'DE', default_tax_rate: 7, timezone: 'Europe/Berlin' })])[0]
    const [businessId] = database.seed('businesses', [factory.business({ slug, market_id: marketId, is_partner: 1, offers_pickup: 1 })])
    const [productId] = database.seed('products', [factory.product({ business_id: businessId, name: 'Schnitzel', price: 1650 })])
    database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(),
      business_id: businessId,
      country: 'DE',
      stripe_account_id: accountId,
      wero_settlement_enabled: weroOptIn ? 1 : 0,
    }])

    const visitorToken = `visitorwero${slug.replaceAll(/[^a-z0-9]/gi, '')}123456`
    const placed = await placeOrder({
      businessSlug: slug,
      fulfilment: 'pickup',
      customerName: 'Lena Meyer',
      customerEmail: `${slug}@example.invalid`,
      lines: [{ productId: productId!, quantity: 1 }],
      paymentPreference: 'card',
      visitorToken,
      userId: null,
    }, undefined, async () => true)
    if (!placed.ok || !placed.orderId)
      throw new Error(`Order placement failed: ${JSON.stringify(placed)}`)

    const orderId = placed.orderId
    const savedOrder = await db.selectFrom('orders').where('id', '=', orderId).select(['uuid', 'total_amount']).executeTakeFirstOrThrow()
    const plan = await orderConnectPayment(orderId)
    if (!plan)
      throw new Error('Expected saved order_connect_payments row')

    return { orderId, orderUuid: String(savedOrder.uuid), totalCents: Number(savedOrder.total_amount), plan, buyer: { visitorToken, userId: null } }
  }

  const available = { available: true }
  const disabled = { available: false }
  const configuration = {
    parent: 'pmc_weroSandboxFixture', active: true, livemode: false,
    card: available, ideal: available, wero: available,
  }

  for (const [reason, override] of [
    ['other-parent', { parent: 'pmc_other' }],
    ['inactive', { active: false }],
    ['live', { livemode: true }],
    ['missing-wero', { wero: undefined }],
    ['disabled-wero', { wero: disabled }],
    ['disabled-card', { card: disabled }],
    ['disabled-ideal', { ideal: disabled }],
  ] as const) {
    test(`keeps platform checkout for a merchant configuration with ${reason}`, async () => {
      const { orderId, buyer } = await seedGermanPartnerOrder(`wero-${reason}`, true)
      const attempts: boolean[] = []
      await preparePayment(orderId, buyer, async () => ({
        publishableKey: 'pk_test_weroFixture',
        destinationEligibility: async () => ({ ready: true, weroEligible: true }),
        paymentConfigurations: async function* () {
          yield { ...configuration, ...override }
        },
        create: async (order, plan, options) => {
          attempts.push(options?.weroEligible === true)
          throw new Error('Simulated create timeout')
        },
        retrieve: async () => { throw new Error('No stored intent') },
      }))
      expect(attempts).toEqual([false])
      expect(await orderConnectPayment(orderId)).toMatchObject({ settlement_merchant: 'platform', wero_configuration: null })
    })
  }

  test('leaves settlement unclaimed when Stripe cannot report merchant availability', async () => {
    const { orderId, buyer } = await seedGermanPartnerOrder('wero-timeout', true)
    let creates = 0
    const setup = await preparePayment(orderId, buyer, async () => ({
      publishableKey: 'pk_test_weroFixture',
      destinationEligibility: async () => ({ ready: true, weroEligible: true }),
      paymentConfigurations: () => { throw new Error('Stripe unavailable') },
      create: async () => {
        creates++
        throw new Error('Unexpected create')
      },
      retrieve: async () => { throw new Error('No stored intent') },
    }))
    expect(setup).toMatchObject({ configured: false })
    expect(creates).toBe(0)
    expect(await orderConnectPayment(orderId)).toMatchObject({ intent_started_at: null, settlement_merchant: null })
  })

  test('does not recreate a connected intent with a different configuration when the original ID is unknown', async () => {
    const { orderId, buyer } = await seedGermanPartnerOrder('legacy-wero', true)
    await db.updateTable('order_connect_payments')
      .set({ settlement_merchant: 'connected', intent_started_at: Math.floor(Date.now() / 1000) - 60 })
      .where('order_id', '=', orderId).execute()
    let creates = 0
    const setup = await preparePayment(orderId, buyer, async () => ({
      publishableKey: 'pk_test_weroFixture',
      destinationEligibility: async () => ({ ready: true, weroEligible: true }),
      create: async () => {
        creates++
        throw new Error('Unexpected provider create')
      },
      retrieve: async () => { throw new Error('No stored intent') },
    }))
    expect(setup).toMatchObject({ configured: false })
    expect(creates).toBe(0)
    expect(await orderConnectPayment(orderId)).toMatchObject({ settlement_merchant: 'connected', wero_configuration: null })
  })

  test('persists connected settlement through retries, handles Wero bank decline, reconciles on_behalf_of on capture, and reverses on cancellation', async () => {
    const { orderId, orderUuid, totalCents, plan, buyer } = await seedGermanPartnerOrder('berlin-wero-kitchen', true)
    const feeCents = connectFee(plan)
    const intentId = 'pi_weroConnected123'
    const chargeId = 'ch_weroConnected123'
    const transferId = 'tr_weroConnected123'
    const feeId = 'fee_weroConnected123'
    const refundId = 're_weroConnected123'

    let createdCount = 0
    const createdOptions: Array<{ weroEligible?: boolean, settlementMerchant?: string | null }> = []
    const excludedCalls: string[][] = []
    let refundedState = false

    const intent: Record<string, unknown> = {
      id: intentId,
      client_secret: `${intentId}_secret_test`,
      amount: totalCents,
      amount_received: 0,
      currency: 'eur',
      livemode: false,
      status: 'requires_payment_method',
      metadata: { orderId: String(orderId), orderUuid, tipamiConnectOrder: plan.uuid },
      transfer_data: { destination },
      application_fee_amount: feeCents,
      on_behalf_of: destination,
      latest_charge: null,
      payment_method_types: ['card', 'ideal', 'wero'],
      payment_method: null,
      last_payment_error: null,
    }

    const readConnectFunds: ReadConnectFunds = async id => ({
      charge: {
        id,
        livemode: false,
        payment_intent: intentId,
        currency: 'eur',
        amount: totalCents,
        amount_captured: totalCents,
        amount_refunded: refundedState ? totalCents : 0,
        paid: true,
        captured: true,
        transfer_data: { destination },
        transfer: transferId,
        application_fee: feeId,
        application_fee_amount: feeCents,
        on_behalf_of: destination,
      },
      transfer: {
        id: transferId,
        livemode: false,
        destination,
        source_transaction: chargeId,
        currency: 'eur',
        amount: totalCents,
        reversed: refundedState,
        amount_reversed: refundedState ? totalCents : 0,
      },
      fee: {
        id: feeId,
        livemode: false,
        account: destination,
        currency: 'eur',
        amount: feeCents,
        amount_refunded: refundedState ? feeCents : 0,
        originating_transaction: chargeId,
        charge: chargeId,
        refunded: refundedState,
      },
    })

    // 1. Simulate a transient provider failure after claimConnectIntent; settlement_merchant must stay locked to 'connected' on retry.
    const accounts: string[] = []
    const failingProvider: CheckoutProvider = {
      paymentConfigurations: async function* (account) {
        accounts.push(account)
        yield { ...configuration, parent: 'pmc_other' }
        yield configuration
      },
      publishableKey: 'pk_test_weroFixture',
      destinationEligibility: async () => ({ ready: true, weroEligible: true }),
      create: async (_order, activePlan, options) => {
        createdOptions.push({ weroEligible: options?.weroEligible, settlementMerchant: activePlan?.settlement_merchant })
        throw new Error('Transient Stripe timeout')
      },
      retrieve: async () => intent as never,
    }

    const firstAttempt = await preparePayment(orderId, buyer, async () => failingProvider)
    expect(firstAttempt?.configured).toBe(false)
    expect(accounts).toEqual([destination])
    expect(createdOptions).toEqual([{ weroEligible: true, settlementMerchant: 'connected' }])
    expect(await orderConnectPayment(orderId)).toMatchObject({
      settlement_merchant: 'connected', wero_configuration: 'pmc_weroSandboxFixture',
    })

    await preparePayment(orderId, buyer, async () => failingProvider)
    expect(accounts).toEqual([destination])
    expect(createdOptions[1]).toEqual({ weroEligible: true, settlementMerchant: 'connected' })

    // Even if the merchant opt-in or env config is later disabled, retrying the claimed order MUST keep settlement_merchant = 'connected' and NEVER flip on_behalf_of.
    env.TIPAMI_STRIPE_EUR_WERO_CHECKOUT_CONFIGURATION = ''
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_weroFixture',
      destinationEligibility: async () => ({ ready: true, weroEligible: false }),
      create: async (_order, activePlan, options) => {
        createdCount++
        createdOptions.push({ weroEligible: options?.weroEligible, settlementMerchant: activePlan?.settlement_merchant })
        expect(usesConnectedSettlement(activePlan)).toBe(true)
        expect(activePlan?.wero_configuration).toBe('pmc_weroSandboxFixture')
        return intent as never
      },
      retrieve: async () => intent as never,
      excludeMethods: async (_id, methods) => {
        excludedCalls.push(methods)
        return intent as never
      },
      connectFunds: readConnectFunds,
    }
    const load = async () => provider

    const setup = await preparePayment(orderId, buyer, load)
    expect(setup).toMatchObject({
      configured: true,
      clientSecret: `${intentId}_secret_test`,
      bankRedirect: true,
      wero: true,
    })
    expect(createdCount).toBe(1)
    expect(createdOptions[2]).toEqual({ weroEligible: true, settlementMerchant: 'connected' })
    expect(excludedCalls).toEqual([])
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intentId, status: 'pending' })

    // 2. Wero bank decline surfaces bankDeclined and allows retry on the same connected-settlement intent.
    intent.last_payment_error = { code: 'payment_method_customer_decline', payment_method: { type: 'wero' } }
    const declinedSetup = await preparePayment(orderId, buyer, load)
    expect(declinedSetup).toMatchObject({
      configured: true,
      bankRedirect: true,
      wero: true,
      bankDeclined: true,
    })

    // 3. Successful Wero bank return confirms payment and settles connected funds via on_behalf_of verification.
    intent.last_payment_error = null
    intent.status = 'succeeded'
    intent.amount_received = totalCents
    intent.latest_charge = chargeId
    intent.payment_method = { type: 'wero' }

    expect(await confirmPayment(intentId, buyer, load)).toEqual({ ok: true })
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intentId, status: 'succeeded' })
    assertDatabaseHas('order_connect_payments', {
      order_id: orderId,
      settlement_merchant: 'connected',
      stripe_charge_id: chargeId,
      stripe_transfer_id: transferId,
      stripe_fee_id: feeId,
    })

    // Webhook replay is idempotent and succeeds cleanly.
    const { stripe } = await import('@stacksjs/payments')
    const payload = JSON.stringify({ id: 'evt_wero_succeeded', type: 'payment_intent.succeeded', livemode: false, data: { object: intent } })
    const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
    const webhookRes = await receiveOrderPaymentWebhook(new Request('https://tipami.example.invalid/api/payment/order-webhook', {
      method: 'POST',
      body: payload,
      headers: { 'stripe-signature': signature },
    }), (id, meta) => settleOrderPaymentEvent(id, meta, load))
    expect(webhookRes.status).toBe(200)

    // 4. Cancellation refunds buyer, reverses transfer + application fee, and verifies on_behalf_of end to end.
    await recordOrderCancellation(orderId, null, null, 'kitchen')
    const cancellation = await db.selectFrom('delivery_cancellations').where('order_id', '=', orderId).selectAll().executeTakeFirstOrThrow()

    const refundProvider: OrderRefundProvider = {
      intent: async () => intent as never,
      cancel: async () => intent as never,
      connectFunds: readConnectFunds,
      refunds: async () => refundedState
        ? [{
            id: refundId,
            payment_intent: intentId,
            charge: chargeId,
            amount: totalCents,
            currency: 'eur',
            status: 'succeeded',
            metadata: { tipamiCancellationId: cancellation.uuid },
          }]
        : [],
      refund: async (_refundIntent, amount, cancellationUuid) => {
        refundedState = true
        return {
          id: refundId,
          payment_intent: intentId,
          charge: chargeId,
          amount,
          currency: 'eur',
          status: 'succeeded',
          metadata: { tipamiCancellationId: cancellationUuid },
        }
      },
    }

    await reconcileOrderCancellation(Number(cancellation.id), 1, async () => refundProvider)
    assertDatabaseHas('delivery_cancellations', { order_id: orderId, payment_state: 'refunded' })
    const updatedPlan = await orderConnectPayment(orderId)
    expect(updatedPlan?.reversed_at).toBeTruthy()
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'payout', external_reference: transferId })
  })

  test('enforces on_behalf_of matching on both connected and platform plans and excludes wero on platform orders', async () => {
    // Platform-settled German merchant (wero_settlement_enabled = 0)
    const { orderId, orderUuid, totalCents, plan, buyer } = await seedGermanPartnerOrder('berlin-platform-kitchen', false)
    const feeCents = connectFee(plan)
    const excludedCalls: string[][] = []

    const intent: Record<string, unknown> = {
      id: 'pi_platformEur123',
      client_secret: 'pi_platformEur123_secret',
      amount: totalCents,
      amount_received: 0,
      currency: 'eur',
      livemode: false,
      status: 'requires_payment_method',
      metadata: { orderId: String(orderId), orderUuid, tipamiConnectOrder: plan.uuid },
      transfer_data: { destination },
      application_fee_amount: feeCents,
      on_behalf_of: null,
      latest_charge: 'ch_platformEur123',
      payment_method_types: ['card', 'ideal', 'wero'],
    }

    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_weroFixture',
      destinationEligibility: async () => ({ ready: true, weroEligible: false }),
      create: async (_order, activePlan, options) => {
        expect(options?.weroEligible).toBeUndefined()
        expect(activePlan?.settlement_merchant).toBe('platform')
        return intent as never
      },
      retrieve: async () => intent as never,
      excludeMethods: async (_id, methods) => {
        excludedCalls.push(methods)
        intent.payment_method_types = ['card', 'ideal']
        return intent as never
      },
    }

    const setup = await preparePayment(orderId, buyer, async () => provider)
    expect(setup).toMatchObject({ configured: true, bankRedirect: true })
    expect(setup?.wero).toBeUndefined()
    expect(excludedCalls).toEqual([['wero']])
    assertDatabaseHas('order_connect_payments', { order_id: orderId, settlement_merchant: 'platform' })

    const platformPlan = (await orderConnectPayment(orderId))!
    // Platform plan MUST reject an intent or charge that unexpectedly sets on_behalf_of.
    expect(connectIntentMatches({ transfer_data: { destination }, application_fee_amount: feeCents, on_behalf_of: destination }, platformPlan)).toBe(false)
    expect(connectIntentMatches({ transfer_data: { destination }, application_fee_amount: feeCents, on_behalf_of: null }, platformPlan)).toBe(true)

    const platformChargeWithUnexpectedOnBehalfOf = await verifyConnectFunds(platformPlan, { id: 'pi_platformEur123', latest_charge: 'ch_platformEur123' }, async id => ({
      charge: {
        id,
        livemode: false,
        payment_intent: 'pi_platformEur123',
        currency: 'eur',
        amount: totalCents,
        amount_captured: totalCents,
        amount_refunded: 0,
        paid: true,
        captured: true,
        transfer_data: { destination },
        transfer: 'tr_platformEur123',
        application_fee: 'fee_platformEur123',
        application_fee_amount: feeCents,
        on_behalf_of: destination,
      },
      transfer: {
        id: 'tr_platformEur123',
        livemode: false,
        destination,
        source_transaction: id,
        currency: 'eur',
        amount: totalCents,
        reversed: false,
        amount_reversed: 0,
      },
      fee: {
        id: 'fee_platformEur123',
        livemode: false,
        account: destination,
        currency: 'eur',
        amount: feeCents,
        amount_refunded: 0,
        originating_transaction: id,
        charge: id,
        refunded: false,
      },
    }))
    expect(platformChargeWithUnexpectedOnBehalfOf).toEqual({ state: 'review' })

    // Connected plan MUST reject an intent or charge missing on_behalf_of or pointing at a different account.
    const connectedDestination = 'acct_deWeroSettlement2'
    const connectedOrder = await seedGermanPartnerOrder('berlin-connected-mismatch', true, connectedDestination)
    await claimConnectIntent(connectedOrder.plan, configuration.parent)
    const connectedPlan = (await orderConnectPayment(connectedOrder.orderId))!
    const connectedFee = connectFee(connectedPlan)

    expect(connectIntentMatches({ transfer_data: { destination: connectedDestination }, application_fee_amount: connectedFee, on_behalf_of: null }, connectedPlan)).toBe(false)
    expect(connectIntentMatches({ transfer_data: { destination: connectedDestination }, application_fee_amount: connectedFee, on_behalf_of: 'acct_otherMerchant' }, connectedPlan)).toBe(false)
    expect(connectIntentMatches({ transfer_data: { destination: connectedDestination }, application_fee_amount: connectedFee, on_behalf_of: connectedDestination }, connectedPlan)).toBe(true)

    const connectedChargeMissingOnBehalfOf = await verifyConnectFunds(connectedPlan, { id: 'pi_connMismatch1', latest_charge: 'ch_connMismatch1' }, async id => ({
      charge: {
        id,
        livemode: false,
        payment_intent: 'pi_connMismatch1',
        currency: 'eur',
        amount: connectedOrder.totalCents,
        amount_captured: connectedOrder.totalCents,
        amount_refunded: 0,
        paid: true,
        captured: true,
        transfer_data: { destination: connectedDestination },
        transfer: 'tr_connMismatch1',
        application_fee: 'fee_connMismatch1',
        application_fee_amount: connectedFee,
        on_behalf_of: null,
      },
      transfer: {
        id: 'tr_connMismatch1',
        livemode: false,
        destination: connectedDestination,
        source_transaction: id,
        currency: 'eur',
        amount: connectedOrder.totalCents,
        reversed: false,
        amount_reversed: 0,
      },
      fee: {
        id: 'fee_connMismatch1',
        livemode: false,
        account: connectedDestination,
        currency: 'eur',
        amount: connectedFee,
        amount_refunded: 0,
        originating_transaction: id,
        charge: id,
        refunded: false,
      },
    }))
    expect(connectedChargeMissingOnBehalfOf).toEqual({ state: 'review' })
  })
})
