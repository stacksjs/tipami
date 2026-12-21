import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { config } from '@stacksjs/config'

/*
 * The thin layer between Tipami's money code and Stripe.
 *
 * Every rule about when money moves is tested against plain data elsewhere.
 * These adapters are what turns those decisions into requests, and the
 * request is where a missing idempotency key charges a buyer twice, or an
 * exchange-rate quote that does not cover the merchant's net pays them short.
 * Stripe here is a recording fake standing where the SDK stands.
 */

interface Call { method: string, args: unknown[] }
const calls: Call[] = []
const answers = new Map<string, (...args: unknown[]) => unknown>()

function answer(method: string, reply: (...args: unknown[]) => unknown): void {
  answers.set(method, reply)
}

function record(method: string) {
  return async (...args: unknown[]) => {
    calls.push({ method, args })
    const reply = answers.get(method)
    if (!reply)
      throw new Error(`Unexpected Stripe call: ${method}`)
    return reply(...args)
  }
}

const fakeStripe = {
  paymentIntents: { create: record('paymentIntents.create'), retrieve: record('paymentIntents.retrieve'), update: record('paymentIntents.update') },
  refunds: { create: record('refunds.create'), retrieve: record('refunds.retrieve') },
  balance: { retrieve: record('balance.retrieve') },
  transfers: { create: record('transfers.create'), list: record('transfers.list'), listReversals: record('transfers.listReversals'), createReversal: record('transfers.createReversal') },
  charges: { retrieve: record('charges.retrieve') },
  rawRequest: record('rawRequest'),
}

const payments = await import('@stacksjs/payments')
mock.module('@stacksjs/payments', () => ({ ...payments, stripe: fakeStripe }))

const { fullyCaptured, retrieveStripePaymentIntent } = await import('../../app/Actions/Payment/group-card')
const { stripeAdjustments } = await import('../../app/Actions/Payment/adjustment-charge')
const { readConnectRecipient, stripeWalletTransfers, walletTransferObjectId } = await import('../../app/Actions/Payment/wallet-transfer-provider')

const stripeConfig = config.payment!.stripe as { secretKey: string, publishableKey: string }
const original = { ...stripeConfig }

beforeEach(() => {
  calls.length = 0
  answers.clear()
  Object.assign(stripeConfig, { secretKey: 'sk_test_adapters', publishableKey: 'pk_test_adapters' })
})

afterEach(() => {
  Object.assign(stripeConfig, original)
})

function balance(entries: Record<string, number>) {
  return {
    livemode: false,
    available: Object.entries(entries).map(([currency, card]) => ({ currency, amount: card, source_types: { card } })),
  }
}

describe('a group share card payment', () => {
  const charge = { livemode: false, disputed: false, amount_refunded: 0, amount_captured: 1250 }

  test('counts only when its charge captured the whole amount, in this mode, and nothing was taken back', () => {
    expect(fullyCaptured({ amount: 1250, latest_charge: charge })).toBe(true)
    expect(fullyCaptured({ amount: 1250, latest_charge: 'ch_unexpanded' })).toBe(false)
    expect(fullyCaptured({ amount: 1250, latest_charge: null })).toBe(false)
    expect(fullyCaptured({ amount: 1250, latest_charge: { ...charge, disputed: true } })).toBe(false)
    expect(fullyCaptured({ amount: 1250, latest_charge: { ...charge, amount_refunded: 1 } })).toBe(false)
    expect(fullyCaptured({ amount: 1250, latest_charge: { ...charge, amount_captured: 1249 } })).toBe(false)
    expect(fullyCaptured({ amount: 1250, latest_charge: { ...charge, livemode: true } })).toBe(false)
  })

  test('is read with its charge expanded and reduced to what the settlement checks', async () => {
    answer('paymentIntents.retrieve', () => ({
      id: 'pi_share', status: 'succeeded', livemode: false, amount: 1250, amount_received: 1250, currency: 'usd',
      metadata: { groupShareUuid: 'share-1' }, latest_charge: charge, transfer_data: null, application_fee_amount: null,
    }))

    expect(await retrieveStripePaymentIntent('pi_share')).toEqual({
      id: 'pi_share', status: 'succeeded', livemode: false, amount: 1250, amountReceived: 1250, currency: 'usd', metadata: { groupShareUuid: 'share-1' },
    })
    expect(calls).toEqual([{ method: 'paymentIntents.retrieve', args: ['pi_share', { expand: ['latest_charge'] }] }])
  })

  test('is refused when the money went to a merchant directly, or Stripe could not be read', async () => {
    const intent = { id: 'pi_share', status: 'succeeded', livemode: false, amount: 1250, amount_received: 1250, currency: 'usd', metadata: {}, latest_charge: charge }
    answer('paymentIntents.retrieve', () => ({ ...intent, transfer_data: { destination: 'acct_merchant' } }))
    expect(await retrieveStripePaymentIntent('pi_share')).toBeNull()

    answer('paymentIntents.retrieve', () => ({ ...intent, application_fee_amount: 100 }))
    expect(await retrieveStripePaymentIntent('pi_share')).toBeNull()

    answer('paymentIntents.retrieve', () => {
      throw new Error('network down')
    })
    expect(await retrieveStripePaymentIntent('pi_share')).toBeNull()
  })

  test('is never looked up without a usable pair of test keys', async () => {
    Object.assign(stripeConfig, { secretKey: 'sk_live_real', publishableKey: 'pk_live_real' })
    expect(await retrieveStripePaymentIntent('pi_share')).toBeNull()
    expect(calls).toEqual([])
  })
})

describe('the charge for a change to a placed order', () => {
  const change = { uuid: 'adj-1', amountCents: 300, currency: 'EUR', orderId: 7, orderUuid: 'order-7' }

  test('is refused without usable keys', async () => {
    Object.assign(stripeConfig, { secretKey: '', publishableKey: '' })
    expect(await stripeAdjustments()).toHaveProperty('reason')
  })

  test('is its own payment, named for the change and keyed so asking twice is one charge', async () => {
    const provider = await stripeAdjustments()
    if ('reason' in provider)
      throw new Error(provider.reason)
    expect(provider.publishableKey).toBe('pk_test_adapters')

    answer('paymentIntents.create', () => ({ id: 'pi_change' }))
    await provider.charge(change)
    await provider.charge(change)
    const [first, second] = calls
    expect(first!.args[0]).toEqual({
      amount: 300, currency: 'eur', automatic_payment_methods: { enabled: true },
      metadata: { orderId: '7', orderUuid: 'order-7', orderAdjustment: 'adj-1' },
    })
    expect(first!.args[1]).toEqual({ idempotencyKey: payments.stacksIdempotencyKey('tipami.order.adjustment', 'adj-1') })
    expect(second!.args).toEqual(first!.args)
  })

  test('moves an unpaid payment, with the platform fee only when the payment is a destination charge', async () => {
    const provider = await stripeAdjustments()
    if ('reason' in provider)
      throw new Error(provider.reason)
    answer('paymentIntents.update', () => ({ id: 'pi_order' }))

    await provider.amend('pi_order', 2400)
    await provider.amend('pi_order', 2400, 240)
    expect(calls.map(call => call.args)).toEqual([
      ['pi_order', { amount: 2400 }],
      ['pi_order', { amount: 2400, application_fee_amount: 240 }],
    ])
  })

  test('gives a change back once per change, payment and amount', async () => {
    const provider = await stripeAdjustments()
    if ('reason' in provider)
      throw new Error(provider.reason)
    answer('refunds.create', () => ({ id: 're_change', amount: 300, currency: 'eur', status: 'succeeded' }))

    expect(await provider.refund('pi_change', 300, 'adj-1')).toMatchObject({ id: 're_change' })
    expect(calls[0]!.args).toEqual([
      { payment_intent: 'pi_change', amount: 300, metadata: { tipamiOrderAdjustment: 'adj-1' } },
      { idempotencyKey: payments.stacksIdempotencyKey('tipami.order.adjustment.refund', 'adj-1', 'pi_change', '300') },
    ])
  })
})

describe('a merchant transfer recipient', () => {
  const funding = { currency: 'usd' as const, cents: 1000, fxQuote: null, fxExpiresAt: null }
  const destination = { account: 'acct_merchant', currency: 'usd' as const, cents: 1000 }
  const transfer = { id: 'tr_1', destination_payment: 'py_1' } as never
  const paid = {
    id: 'py_1', livemode: false, paid: true, source_transfer: 'tr_1', amount: 1000, currency: 'usd',
    balance_transaction: { source: 'py_1', currency: 'usd', net: 1000 },
  }

  test('names objects by id whether Stripe expanded them or not', () => {
    expect(walletTransferObjectId('tr_1')).toBe('tr_1')
    expect(walletTransferObjectId({ id: 'tr_1' })).toBe('tr_1')
    expect(walletTransferObjectId(null)).toBeUndefined()
  })

  test('matches only the payment that transfer created, for the funded amount, landing as the merchant net', async () => {
    const read = (payment: object) => readConnectRecipient(transfer, destination, funding, { recipientPayment: async () => payment as never })

    expect(await read(paid)).toEqual({ state: 'matched', rate: 1 })
    expect(await readConnectRecipient({ id: 'tr_1', destination_payment: null } as never, destination, funding, { recipientPayment: async () => paid as never }))
      .toEqual({ state: 'awaiting_confirmation' })
    expect(await read({ ...paid, balance_transaction: 'txn_unexpanded' })).toEqual({ state: 'awaiting_confirmation' })
    for (const wrong of [
      { id: 'py_other' }, { livemode: true }, { paid: false }, { source_transfer: 'tr_other' }, { amount: 999 }, { currency: 'eur' },
      { balance_transaction: { source: 'py_other', currency: 'usd', net: 1000 } },
      { balance_transaction: { source: 'py_1', currency: 'eur', net: 1000 } },
      { balance_transaction: { source: 'py_1', currency: 'usd', net: 999 } },
    ])
      expect(await read({ ...paid, ...wrong })).toEqual({ state: 'review' })
  })

  test('reports the conversion rate when the platform funded a euro net with dollars', async () => {
    const usdFunding = { currency: 'usd' as const, cents: 1087, fxQuote: 'fxq_1', fxExpiresAt: 1 }
    const euro = { account: 'acct_merchant', currency: 'eur' as const, cents: 1000 }
    const payment = { ...paid, amount: 1087, balance_transaction: { source: 'py_1', currency: 'eur', net: 1000, exchange_rate: 0.92 } }
    expect(await readConnectRecipient(transfer, euro, usdFunding, { recipientPayment: async () => payment as never }))
      .toEqual({ state: 'matched', rate: 0.92 })
  })
})

describe('funding a merchant transfer', () => {
  async function provider() {
    const transfers = await stripeWalletTransfers()
    if (!transfers)
      throw new Error('Stripe keys are configured for this test')
    return transfers
  }

  const quote = (fields: Record<string, unknown> = {}) => ({
    id: 'fxq_abc123', livemode: false, to_currency: 'eur', lock_status: 'active', lock_expires_at: Math.floor(Date.now() / 1000) + 300,
    usage: { type: 'transfer', transfer: { destination: 'acct_merchant' } }, rates: { usd: { rate_details: { base_rate: 0.8 } } }, ...fields,
  })

  test('is unavailable without keys', async () => {
    Object.assign(stripeConfig, { secretKey: '', publishableKey: '' })
    expect(await stripeWalletTransfers()).toBeNull()
  })

  test('uses the card balance in the transfer currency when it covers the net', async () => {
    answer('balance.retrieve', () => balance({ eur: 5000 }))
    expect(await (await provider()).funding('acct_merchant', 'eur', 1000)).toEqual({ currency: 'eur', cents: 1000, fxQuote: null, fxExpiresAt: null })
    expect(calls.map(call => call.method)).toEqual(['balance.retrieve'])
  })

  test('refuses a balance read from the other mode', async () => {
    answer('balance.retrieve', () => ({ ...balance({ eur: 5000 }), livemode: true }))
    await expect((await provider()).funding('acct_merchant', 'eur', 1000)).rejects.toThrow(/other mode/)
  })

  test('converts dollars at a locked quote when the euro balance is short, for exactly the euro net', async () => {
    const locked = quote()
    answer('balance.retrieve', () => balance({ eur: 10, usd: 5000 }))
    answer('rawRequest', () => locked)

    expect(await (await provider()).funding('acct_merchant', 'eur', 1000))
      .toEqual({ currency: 'usd', cents: 1250, fxQuote: 'fxq_abc123', fxExpiresAt: locked.lock_expires_at })
    expect(calls[1]!.args.slice(0, 3)).toEqual(['POST', '/v1/fx_quotes', {
      to_currency: 'eur', from_currencies: ['usd'], lock_duration: 'five_minutes', usage: { type: 'transfer', transfer: { destination: 'acct_merchant' } },
    }])
  })

  test('has nothing to offer when dollars cannot cover it either, or the short currency is dollars', async () => {
    answer('balance.retrieve', () => balance({ eur: 10, usd: 1000 }))
    answer('rawRequest', () => quote())
    expect(await (await provider()).funding('acct_merchant', 'eur', 1000)).toBeNull()

    calls.length = 0
    answer('balance.retrieve', () => balance({ usd: 10, eur: 5000 }))
    expect(await (await provider()).funding('acct_merchant', 'usd', 1000)).toBeNull()
    expect(calls.map(call => call.method)).toEqual(['balance.retrieve'])
  })

  test('rejects a quote that is not for this transfer, has lapsed, or cannot express the net exactly', async () => {
    answer('balance.retrieve', () => balance({ eur: 0, usd: 50_000 }))
    const transfers = await provider()
    for (const wrong of [
      { livemode: true }, { id: 'not-a-quote' }, { to_currency: 'usd' }, { usage: { type: 'payment' } },
      { usage: { type: 'transfer', transfer: { destination: 'acct_other' } } }, { lock_status: 'expired' },
      { lock_expires_at: Math.floor(Date.now() / 1000) - 1 }, { rates: { usd: { rate_details: { base_rate: 0 } } } }, { rates: {} },
    ]) {
      answer('rawRequest', () => quote(wrong))
      await expect(transfers.funding('acct_merchant', 'eur', 1000)).rejects.toThrow(/invalid transfer quote/)
    }

    // 1000 / 3 rounds to 333 dollar cents, which convert back to 999 euro cents: short of the net.
    answer('rawRequest', () => quote({ rates: { usd: { rate_details: { base_rate: 3 } } } }))
    await expect(transfers.funding('acct_merchant', 'eur', 1000)).rejects.toThrow(/exact merchant proceeds/)
  })

  test('sends a wallet or courier transfer once per reference, through the quote when there is one', async () => {
    answer('transfers.create', () => ({ id: 'tr_card' }))
    answer('rawRequest', () => ({ id: 'tr_fx' }))
    const transfers = await provider()

    await transfers.create('acct_merchant', 'group-1', 'order-1', { currency: 'usd', cents: 900, fxQuote: null, fxExpiresAt: null })
    await transfers.createCourier('acct_courier', 'group-2', 'request-2', { currency: 'usd', cents: 1250, fxQuote: 'fxq_abc123', fxExpiresAt: 1 })

    const [card, fx] = calls
    expect(card!.args[0]).toEqual({ destination: 'acct_merchant', transfer_group: 'group-1', amount: 900, currency: 'usd', source_type: 'card', metadata: { tipamiConnectOrder: 'order-1' } })
    expect(card!.args[1]).toMatchObject({ idempotencyKey: payments.stacksIdempotencyKey('tipami.wallet-transfer', 'order-1'), maxNetworkRetries: 0 })
    expect(fx!.args.slice(0, 3)).toEqual(['POST', '/v1/transfers', {
      destination: 'acct_courier', transfer_group: 'group-2', amount: 1250, currency: 'usd', source_type: 'card',
      metadata: { tipamiCourierTransfer: 'request-2' }, fx_quote: 'fxq_abc123',
    }])
    expect(fx!.args[3]).toMatchObject({ idempotencyKey: payments.stacksIdempotencyKey('tipami.courier-transfer', 'request-2') })
  })

  test('reverses a transfer once per reason and reference, and reads the merchant side on their account', async () => {
    answer('transfers.createReversal', () => ({ id: 'trr_1' }))
    answer('charges.retrieve', () => ({ id: 'py_1' }))
    answer('refunds.retrieve', () => ({ id: 'pyr_1' }))
    const transfers = await provider()

    await transfers.reverse('tr_1', 500, 'issue-9', 'support')
    await transfers.reverse('tr_1', 500, 'cancel-3')
    await transfers.recipientPayment('acct_merchant', 'py_1')
    await transfers.recipientRefund('acct_merchant', 'pyr_1')

    expect(calls[0]!.args.slice(0, 2)).toEqual(['tr_1', { amount: 500, metadata: { tipamiOrderIssue: 'issue-9' } }])
    expect(calls[0]!.args[2]).toMatchObject({ idempotencyKey: payments.stacksIdempotencyKey('tipami.wallet-support-reversal', 'tr_1', 'issue-9') })
    expect(calls[1]!.args.slice(0, 2)).toEqual(['tr_1', { amount: 500, metadata: { tipamiCancellationId: 'cancel-3' } }])
    expect(calls[1]!.args[2]).toMatchObject({ idempotencyKey: payments.stacksIdempotencyKey('tipami.wallet-transfer-reversal', 'tr_1', 'cancel-3') })
    expect(calls[2]!.args[2]).toMatchObject({ stripeAccount: 'acct_merchant' })
    expect(calls[3]!.args[2]).toMatchObject({ stripeAccount: 'acct_merchant' })
  })
})
