import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { env } from '@stacksjs/env'
import { log } from '@stacksjs/logging'
import { runGuards } from '../../app/Actions/Admin/guards'
import { receiveOrderPaymentWebhook } from '../../app/Actions/Payment/order-webhook'
import { assessKeys, sandboxKeys } from '../../app/Actions/Payment/sandbox'
import { ignoredStripeEvent, isExpectedStripeMode, isStripeCheckoutSessionId, stripeCheckoutSessionPrefix, stripeMode, stripePaymentNote } from '../../app/Actions/Payment/stripe-mode'
import { refreshDatabase } from '../support/database'

refreshDatabase()

const previousMode = env.TIPAMI_STRIPE_MODE
const originalStripe = config.payment.stripe
const previousSecret = process.env.STRIPE_ORDER_WEBHOOK_SECRET
const webhookSecret = 'whsec_stripemodefixture'

function useMode(mode: 'test' | 'live' | undefined) {
  env.TIPAMI_STRIPE_MODE = mode as never
  config.payment.stripe = {
    ...originalStripe,
    secretKey: mode === 'live' ? 'sk_live_modefixture' : 'sk_test_modefixture',
    publishableKey: mode === 'live' ? 'pk_live_modefixture' : 'pk_test_modefixture',
  }
}

beforeEach(() => {
  process.env.STRIPE_ORDER_WEBHOOK_SECRET = webhookSecret
})

afterEach(() => {
  env.TIPAMI_STRIPE_MODE = previousMode as never
  config.payment.stripe = originalStripe
  if (previousSecret === undefined)
    delete process.env.STRIPE_ORDER_WEBHOOK_SECRET
  else
    process.env.STRIPE_ORDER_WEBHOOK_SECRET = previousSecret
})

describe('configured Stripe mode', () => {
  test('defaults to test, and only an explicit live means live', () => {
    for (const value of [undefined, '', 'test', 'production', 'LIVEish']) {
      env.TIPAMI_STRIPE_MODE = value as never
      expect(stripeMode()).toBe('test')
    }
    for (const value of ['live', ' Live ']) {
      env.TIPAMI_STRIPE_MODE = value as never
      expect(stripeMode()).toBe('live')
    }
  })

  test('accepts only objects from the configured mode, and never one without a flag', () => {
    useMode('test')
    expect(isExpectedStripeMode({ livemode: false })).toBe(true)
    expect(isExpectedStripeMode({ livemode: true })).toBe(false)
    expect(isExpectedStripeMode({})).toBe(false)
    expect(isExpectedStripeMode(null)).toBe(false)
    expect(stripeCheckoutSessionPrefix()).toBe('cs_test_')
    expect(isStripeCheckoutSessionId('cs_test_a1B2c3')).toBe(true)
    expect(isStripeCheckoutSessionId('cs_live_a1B2c3')).toBe(false)
    expect(stripePaymentNote()).toContain('No money moved')

    useMode('live')
    expect(isExpectedStripeMode({ livemode: true })).toBe(true)
    expect(isExpectedStripeMode({ livemode: false })).toBe(false)
    expect(isExpectedStripeMode({ livemode: null })).toBe(false)
    expect(stripeCheckoutSessionPrefix()).toBe('cs_live_')
    expect(isStripeCheckoutSessionId('cs_live_a1B2c3')).toBe(true)
    expect(isStripeCheckoutSessionId('cs_test_a1B2c3')).toBe(false)
    expect(stripePaymentNote()).not.toContain('test')
  })

  test('live mode takes only a complete pair of live keys, test mode only test keys', () => {
    expect('reason' in assessKeys('sk_live_abc', 'pk_live_abc', 'live')).toBe(false)
    for (const [secret, publishable] of [['sk_test_abc', 'pk_test_abc'], ['sk_live_abc', 'pk_test_abc'], ['rk_live_abc', 'pk_live_abc'], ['sk_live_abc', '']] as const)
      expect(assessKeys(secret, publishable, 'live')).toMatchObject({ detailKey: 'invalid_keys' })
    expect(assessKeys('', '', 'live')).toMatchObject({ detailKey: 'no_provider' })
    expect(assessKeys('sk_live_abc', 'pk_live_abc', 'test')).toMatchObject({ detailKey: 'live_key' })

    useMode('live')
    expect(sandboxKeys()).toEqual({ secret: 'sk_live_modefixture', publishable: 'pk_live_modefixture' })
  })

  test('the demo checks fail while the deployment can take real money', async () => {
    useMode('live')
    const payments = (await runGuards()).results.find(result => result.key === 'payments')
    expect(payments).toEqual({ key: 'payments', ok: false, detailKey: 'live_mode' })

    useMode('test')
    expect((await runGuards()).results.find(result => result.key === 'payments')).toMatchObject({ ok: true, detailKey: 'test_keys' })
  })
})

describe('webhook events from another mode or a connected account', () => {
  async function deliver(fields: { livemode: boolean, account?: string }) {
    const { stripe } = await import('@stacksjs/payments')
    const settled: string[] = []
    const payload = JSON.stringify({
      id: `evt_mode${settled.length}`, type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_modefixture', metadata: { orderId: '1', orderUuid: 'u' } } },
      ...fields,
    })
    const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: webhookSecret })
    const response = await receiveOrderPaymentWebhook(new Request('https://tipami.example.invalid/api/payment/order-webhook', {
      method: 'POST', body: payload, headers: { 'stripe-signature': signature },
    }), async (intent) => {
      settled.push(intent)
      return true
    })
    return { status: response.status, settled }
  }

  test.each(['test', 'live'] as const)('a %s-mode deployment settles its own events and acknowledges the others with a reason', async (mode) => {
    useMode(mode)
    const warn = spyOn(log, 'warn').mockImplementation(async () => {})
    try {
      const own = await deliver({ livemode: mode === 'live' })
      expect(own).toEqual({ status: 200, settled: ['pi_modefixture'] })
      expect(warn).not.toHaveBeenCalled()

      const other = await deliver({ livemode: mode !== 'live' })
      expect(other).toEqual({ status: 200, settled: [] })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain(`runs in ${mode} mode`)

      const connected = await deliver({ livemode: mode === 'live', account: 'acct_modefixture' })
      expect(connected).toEqual({ status: 200, settled: [] })
      expect(warn).toHaveBeenCalledTimes(2)
      expect(String(warn.mock.calls[1]?.[0])).toContain('connected-account')
    }
    finally {
      warn.mockRestore()
    }
  })

  test('says which endpoint ignored the event', () => {
    useMode('test')
    const warn = spyOn(log, 'warn').mockImplementation(async () => {})
    try {
      expect(ignoredStripeEvent({ id: 'evt_x', type: 'invoice.paid', livemode: false, account: undefined }, 'csa')).toBe(false)
      expect(ignoredStripeEvent({ id: 'evt_y', type: 'invoice.paid', livemode: true, account: undefined }, 'csa')).toBe(true)
      expect(warn.mock.calls[0]?.[1]).toMatchObject({ endpoint: 'csa', eventId: 'evt_y', eventType: 'invoice.paid' })
    }
    finally {
      warn.mockRestore()
    }
  })
})
