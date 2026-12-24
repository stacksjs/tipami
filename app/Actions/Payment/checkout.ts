import type { Stripe } from '@stacksjs/payments'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { env } from '@stacksjs/env'
import { t } from '../Locale/translate'
import { captureOrderWalletCredit, orderWalletCents } from '../Loyalty/wallet-credit'
import { separatelyChargedCents, unpaidRevision } from '../Order/adjustment-charges'
import { reconcileLateCancellationPayment } from '../Order/cancel'
import { isSepaAdvanceEligible } from '../Order/order-times'
import { reopenAfterRefusedDebit } from '../Order/payment-deadline'
import { publishTrackingChange } from '../Order/tracking-stream'
import { customerIdsForBuyer } from '../Visitor/identity'
import { destinationEligibility, destinationIsReady } from './merchant-connect'
import type { OrderConnectPayment, ReadConnectFunds } from './order-connect'
import { claimConnectIntent, connectFee, connectIntentMatches, isDestinationChargePlan, isWalletTransferPlan, orderConnectPayment, readStripeConnectFunds, recordConnectFunds, usesConnectedSettlement, verifyConnectFunds, walletTransferGroup } from './order-connect'
import { sandboxKeys } from './sandbox'
import { queueWalletTransfer } from './wallet-transfer'
import { isExpectedStripeMode, stripeMode, stripePaymentNote } from './stripe-mode'
import { reportProviderFailure } from './provider-error'

export { assessKeys, sandboxKeys } from './sandbox'

/**
 * Taking the money.
 *
 * Sandbox by default. The public demo never processes a real payment: the
 * businesses that can be ordered from are invented, so a live key there would
 * charge a real card on behalf of a restaurant that does not exist. The key
 * guard refuses a live secret key outright unless an operator has explicitly
 * switched the deployment to live mode (`TIPAMI_STRIPE_MODE`, see
 * `./stripe-mode`), and every intent read back must belong to that same mode.
 *
 * The intent is created through `@stacksjs/payments`, which wraps the Stripe
 * SDK with the framework's lazy client and idempotency helpers, so this file
 * says what Tipami wants and nothing about how Stripe is reached.
 */

export interface PaymentSetup {
  /** Whether a payment can be attempted at all. */
  configured: boolean
  publishableKey: string
  clientSecret?: string
  transactionId?: string
  paymentPreference?: 'card' | 'wallet'
  bankRedirect?: boolean
  bankDeclined?: boolean
  wero?: boolean
  sepaDebit?: boolean
  bankFailed?: boolean
  processing?: boolean
  paid?: boolean
  /** Cents, for the sandbox badge to state what would be charged. */
  amountCents?: number
  currency?: string
  reason?: string
}


type Buyer = { visitorToken: string, userId: number | null, expectedOrderId?: number }
export interface NativePaymentGrant {
  orderId: number
  customerId: number
  uuid: string
  /** Set when the link pays for a change to the order rather than the order itself. */
  trackingToken?: string
  changeId?: string
}
type CheckoutBuyer = Buyer | NativePaymentGrant
type CheckoutOrder = {
  id: number, uuid: string, customer_id: number, business_id: number | null, total_amount: number, currency: string, status: string, tab_id: number | null, payment_preference: string | null
  order_type: string, requires_checkout_payment: number | null, checkout_wallet_cents: number, checkout_wallet_expires_at: number | null, scheduled_for: string | null
  /** How many times the total was changed before anybody paid. See `unpaidRevision`. */
  revision?: number
}
type CheckoutIntent = Pick<Stripe.PaymentIntent, 'id' | 'livemode' | 'amount' | 'amount_received' | 'currency' | 'metadata' | 'status' | 'client_secret'>
  & Partial<Pick<Stripe.PaymentIntent, 'transfer_data' | 'application_fee_amount' | 'latest_charge' | 'transfer_group' | 'payment_method_types' | 'payment_method' | 'on_behalf_of'>>
  & { last_payment_error?: { code?: string, payment_method?: { type: string } | null } | null }
type CheckedFunds = Awaited<ReturnType<typeof verifyConnectFunds>>
type CheckoutPayment = { transaction_id: string | null, status: string, amount: number, currency: string }
type Confirmation = { ok: true, processing?: true, sepaDebit?: true }
  | { ok: false, status: 404 | 409 | 422 | 502, reason: string, walletPending?: true, intentStatus?: CheckoutIntent['status'] }

interface CheckoutConfiguration {
  active: boolean
  livemode: boolean
  parent: string | null
  card?: { available: boolean }
  ideal?: { available: boolean }
  wero?: { available: boolean }
}

export interface CheckoutProvider {
  paymentConfigurations?: (account: string) => AsyncIterable<CheckoutConfiguration>
  publishableKey: string
  create: (order: CheckoutOrder, plan?: OrderConnectPayment, options?: { sepaEligible?: boolean, weroEligible?: boolean }) => Promise<CheckoutIntent>
  retrieve: (id: string) => Promise<CheckoutIntent>
  excludeMethods?: (id: string, methods: string[]) => Promise<CheckoutIntent>
  destinationReady?: typeof destinationIsReady
  destinationEligibility?: typeof destinationEligibility
  connectFunds?: ReadConnectFunds
}

async function supportsWeroCheckout(provider: CheckoutProvider, account: string, parent: string): Promise<boolean> {
  if (!provider.paymentConfigurations)
    return false
  for await (const child of provider.paymentConfigurations(account)) {
    if (child.parent === parent && child.active === true && isExpectedStripeMode(child)
      && child.wero?.available === true && child.card?.available === true && child.ideal?.available === true)
      return true
  }
  return false
}

export function isOrderWeroEligible(
  order: Pick<CheckoutOrder, 'currency' | 'checkout_wallet_cents' | 'order_type'>,
  plan: OrderConnectPayment | undefined,
  merchantWeroEligible = false,
  weroConfiguration = env.TIPAMI_STRIPE_EUR_WERO_CHECKOUT_CONFIGURATION,
): boolean {
  if (order.currency.toLowerCase() !== 'eur' || order.checkout_wallet_cents > 0)
    return false
  if (order.order_type !== 'PICKUP' && order.order_type !== 'DELIVERY')
    return false
  if (!plan || !isDestinationChargePlan(plan))
    return false
  // Once an intent was started, retries must preserve the persisted settlement choice.
  if (plan.settlement_merchant)
    return plan.settlement_merchant === 'connected'
  // Claims made before the settlement column existed always used the platform.
  return !plan.intent_started_at && Boolean(weroConfiguration) && merchantWeroEligible
}

export function isOrderSepaEligible(
  order: Pick<CheckoutOrder, 'currency' | 'checkout_wallet_cents' | 'order_type' | 'scheduled_for'>,
  plan: OrderConnectPayment | undefined,
  now = new Date(),
  sepaConfiguration = env.TIPAMI_STRIPE_EUR_SEPA_CHECKOUT_CONFIGURATION,
): boolean {
  if (!sepaConfiguration || order.currency.toLowerCase() !== 'eur' || order.checkout_wallet_cents > 0)
    return false
  if (order.order_type !== 'PICKUP' && order.order_type !== 'DELIVERY')
    return false
  if (plan && !isDestinationChargePlan(plan))
    return false
  if (usesConnectedSettlement(plan))
    return false
  return isSepaAdvanceEligible(order.scheduled_for, now)
}

export function connectCheckoutMethods(
  currency: string,
  destinationCharge: boolean,
  euroConfiguration?: string,
  sepaConfiguration?: string,
  sepaEligible = false,
  weroConfiguration?: string,
  weroEligible = false,
): Pick<Stripe.PaymentIntentCreateParams, 'allowed_payment_method_types' | 'payment_method_configuration'> {
  // Standalone Wero settles on behalf of an eligible connected EUR merchant and
  // uses its dedicated payment method configuration so platform-settled orders
  // never advertise Wero implicitly.
  if (destinationCharge && currency.toLowerCase() === 'eur' && weroEligible && weroConfiguration)
    return { payment_method_configuration: weroConfiguration }

  // SEPA Direct Debit requires an advance fulfilment slot (>= 6 business days)
  // and its own payment method configuration so short-lead checkouts never expose it.
  if (destinationCharge && currency.toLowerCase() === 'eur' && sepaEligible && sepaConfiguration)
    return { payment_method_configuration: sepaConfiguration }

  // Only the one-time EUR destination flow supports the bank redirect. The
  // mixed wallet flow has a separate capture, transfer and expiry policy.
  if (destinationCharge && currency.toLowerCase() === 'eur' && euroConfiguration)
    return { payment_method_configuration: euroConfiguration }

  return { allowed_payment_method_types: ['card'] }
}

// The allowed method list includes choices the buyer never selected.
function processingSepaDebit(intent: CheckoutIntent): boolean {
  const method = intent.payment_method
  return intent.status === 'processing' && typeof method === 'object' && method?.type === 'sepa_debit'
}

function unsupportedCheckoutMethods(intent: CheckoutIntent, allowSepa = false, allowWero = false): string[] {
  if (intent.status !== 'requires_payment_method' && intent.status !== 'requires_confirmation')
    return []
  const supported = intent.currency === 'eur'
    ? [
        'card',
        'link',
        'ideal',
        ...(allowSepa ? ['sepa_debit'] : []),
        ...(allowWero ? ['wero'] : []),
      ]
    : ['card', 'link']
  return intent.payment_method_types?.filter(method => !supported.includes(method)) ?? []
}

async function stripeSandbox(): Promise<CheckoutProvider | { reason: string }> {
  const keys = sandboxKeys()
  if ('reason' in keys)
    return keys

  const { stripe, stacksIdempotencyKey, destinationPaymentIntentParams } = await import('@stacksjs/payments')
  return {
    publishableKey: keys.publishable,
    paymentConfigurations: account => stripe.paymentMethodConfigurations.list(
      { active: true, limit: 100 },
      { stripeAccount: account, timeout: 4500, maxNetworkRetries: 0 },
    ),
    create: (order, plan, options) => stripe.paymentIntents.create({
      amount: order.total_amount,
      currency: order.currency.toLowerCase(),
      metadata: {
        orderId: String(order.id), orderUuid: order.uuid,
        ...(plan ? { tipamiConnectOrder: plan.uuid! } : {}),
      },
      ...(plan
        ? {
            ...connectCheckoutMethods(
              order.currency,
              isDestinationChargePlan(plan),
              env.TIPAMI_STRIPE_EUR_CHECKOUT_CONFIGURATION,
              env.TIPAMI_STRIPE_EUR_SEPA_CHECKOUT_CONFIGURATION,
              options?.sepaEligible === true,
              plan.wero_configuration ?? undefined,
              options?.weroEligible === true,
            ),
            ...(isDestinationChargePlan(plan)
              ? destinationPaymentIntentParams(plan.total_cents, {
                  destination: plan.stripe_account_id,
                  feeCents: connectFee(plan),
                  onBehalfOf: usesConnectedSettlement(plan),
                })
              : { transfer_group: walletTransferGroup(plan.uuid!) }),
          }
        : { automatic_payment_methods: { enabled: true } }),
      // One key per total. An order changed before it was paid is not the
      // order an earlier key was used for, and must not be handed its intent.
    }, { idempotencyKey: stacksIdempotencyKey('tipami.order.intent', order.uuid, ...(order.revision ? [`r${order.revision}`] : [])) }),
    retrieve: id => stripe.paymentIntents.retrieve(id, { expand: ['payment_method'] }),
    excludeMethods: (id, methods) => stripe.paymentIntents.update(id, {
      excluded_payment_method_types: methods as Stripe.PaymentIntentUpdateParams.ExcludedPaymentMethodType[],
    }),
    destinationReady: destinationIsReady,
    destinationEligibility,
    connectFunds: readStripeConnectFunds,
  }
}

async function buyerOrder(orderId: number, buyer: CheckoutBuyer): Promise<CheckoutOrder | undefined> {
  if (!Number.isSafeInteger(orderId) || orderId < 1)
    return

  if ('orderId' in buyer) {
    if (buyer.orderId !== orderId)
      return
    const order = await db.selectFrom('orders').where('id', '=', orderId)
      .where('uuid', '=', buyer.uuid).where('customer_id', '=', buyer.customerId)
      .select(checkoutOrderFields).executeTakeFirst() as CheckoutOrder | undefined
    return order && await ownCharge(order)
  }

  if (buyer.expectedOrderId !== undefined && buyer.expectedOrderId !== orderId)
    return
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return

  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .where('customer_id', 'in', customerIds)
    .select(checkoutOrderFields)
    .executeTakeFirst() as CheckoutOrder | undefined
  return order && await ownCharge(order)
}

/**
 * The order as its own payment sees it.
 *
 * A change made after an order was paid is charged on its own, so the order's
 * total grows past what its payment was for. Everything below compares the
 * payment with the order, and means the part of the order that payment covers.
 */
async function ownCharge(order: CheckoutOrder): Promise<CheckoutOrder> {
  return {
    ...order,
    total_amount: order.total_amount - order.checkout_wallet_cents - await separatelyChargedCents(order.id),
    revision: await unpaidRevision(order.id),
  }
}

const checkoutOrderFields = ['id', 'uuid', 'customer_id', 'business_id', 'total_amount', 'currency', 'status', 'tab_id', 'payment_preference', 'order_type', 'requires_checkout_payment', 'checkout_wallet_cents', 'checkout_wallet_expires_at', 'scheduled_for'] as const

function intentMatches(intent: CheckoutIntent, order: CheckoutOrder, plan: OrderConnectPayment | undefined): boolean {
  return isExpectedStripeMode(intent) && intent.metadata.orderId === String(order.id) && intent.metadata.orderUuid === order.uuid
    && intent.currency === order.currency.toLowerCase() && intent.amount === order.total_amount
    && (!plan || (plan.cash_cents === intent.amount && plan.currency === intent.currency && plan.uuid === intent.metadata.tipamiConnectOrder))
    && connectIntentMatches(intent, plan)
    && (intent.status !== 'succeeded' || intent.amount_received === order.total_amount)
}

async function checkedFunds(plan: OrderConnectPayment | undefined, intent: CheckoutIntent, provider: CheckoutProvider): Promise<CheckedFunds | undefined> {
  if (!plan || !isDestinationChargePlan(plan) || intent.status !== 'succeeded')
    return
  if (!provider.connectFunds)
    return { state: 'waiting' }

  try {
    return await verifyConnectFunds(plan, intent, provider.connectFunds)
  }
  catch (error) {
    reportProviderFailure('Could not read the Connect funds behind an order payment', error, { orderId: plan.order_id, intentId: intent.id })
    return { state: 'waiting' }
  }
}

function refunded(status: string): boolean {
  return status === 'refunded' || status === 'partiallyRefunded'
}

function unavailable(reason: string, order: CheckoutOrder): PaymentSetup {
  return { configured: false, publishableKey: '', reason, amountCents: order.total_amount, currency: order.currency }
}

function paymentBlock(order: { tab_id: unknown, status: unknown, total_amount: unknown, uuid: unknown }): string | undefined {
  if (order.tab_id != null)
    return t('payment_errors.table_round')
  if (order.status === 'CANCELLED' || order.status === 'REFUNDED' || order.status === 'DELIVERED')
    return t('payment_errors.closed')
  if (!order.uuid || typeof order.total_amount !== 'number' || !Number.isSafeInteger(order.total_amount) || order.total_amount < 1)
    return t('payment_errors.no_amount')
}

async function walletPaid(order: CheckoutOrder): Promise<boolean> {
  return order.checkout_wallet_cents > 0 && order.total_amount === 0
    && await orderWalletCents(order.id, true) === order.checkout_wallet_cents
}

function walletExpired(value: unknown): boolean {
  return typeof value === 'number' && value <= Date.now()
}

/**
 * Where an owned order's own payment stands, reconciling an existing intent
 * even if its confirmation has not arrived.
 *
 * - `settled`: nothing is left to pay (paid, or an order that takes no card).
 * - `closed`: it can no longer be paid (cancelled, refunded, expired).
 * - `unpaid`: the buyer still has to pay, and `intent` says how far they got:
 *   `none` before any intent exists, `requires_payment_method` once one does
 *   (or after a decline), `requires_action` while the bank wants 3-D Secure or
 *   a redirect, `processing` while a debit clears.
 */
export type OrderPaymentProgress
  = | { state: 'settled' | 'closed' }
    | { state: 'unpaid', intent: 'none' | 'requires_payment_method' | 'requires_action' | 'processing', grant: NativePaymentGrant }

export async function orderPaymentProgress(
  orderId: number,
  buyer: Buyer,
  loadProvider = stripeSandbox,
): Promise<OrderPaymentProgress | null> {
  const order = await buyerOrder(orderId, buyer)
  if (!order)
    return null
  if (order.status === 'CANCELLED' || order.status === 'REFUNDED')
    return { state: 'closed' }
  if (order.checkout_wallet_cents && order.total_amount <= 0)
    return { state: await walletPaid(order) ? 'settled' : 'closed' }
  if (paymentBlock(order) || order.requires_checkout_payment === 0
    || (order.order_type !== 'PICKUP' && order.order_type !== 'DELIVERY'))
    return { state: 'settled' }

  const grant = { orderId, customerId: order.customer_id, uuid: order.uuid }
  const payment = await db.selectFrom('payments').where('order_id', '=', order.id)
    .where('payment_provider', '=', 'stripe').select(['status', 'transaction_id', 'provider_captured_at']).executeTakeFirst()
  if (payment?.status === 'succeeded' || payment?.status === 'completed')
    return { state: 'settled' }
  // A failed row is an intent Stripe cancelled: it can never be confirmed,
  // and checkout refuses to start another for the same order.
  if ((walletExpired(order.checkout_wallet_expires_at) && payment?.status !== 'processing')
    || (payment && (refunded(String(payment.status)) || payment.status === 'failed')))
    return { state: 'closed' }
  let intent: 'none' | 'requires_payment_method' | 'requires_action' | 'processing' = payment?.transaction_id ? 'requires_payment_method' : 'none'
  if (payment?.transaction_id && (payment.status === 'pending' || payment.status === 'processing')) {
    // A captured card can be processing locally while the merchant's
    // destination transfer and fee reconcile. The buyer can leave checkout.
    if (payment.provider_captured_at && !order.checkout_wallet_cents)
      return { state: 'settled' }
    const confirmed = await confirmPayment(payment.transaction_id, buyer, loadProvider)
    if (confirmed.ok && !confirmed.processing)
      return { state: 'settled' }
    if (!confirmed.ok && confirmed.status === 409 && !confirmed.walletPending)
      return { state: 'closed' }
    if (!confirmed.ok && confirmed.intentStatus === 'canceled')
      return { state: 'closed' }
    intent = confirmed.ok || (!confirmed.ok && (confirmed.walletPending || confirmed.intentStatus === 'processing'))
      ? 'processing'
      : !confirmed.ok && (confirmed.intentStatus === 'requires_action' || confirmed.intentStatus === 'requires_confirmation')
          ? 'requires_action'
          : 'requires_payment_method'
  }
  if (order.requires_checkout_payment == null && 'reason' in sandboxKeys())
    return { state: 'settled' }

  return { state: 'unpaid', intent, grant }
}

/** The same answer, in the three states the native payment hand-off speaks. */
export async function nativeOrderPayment(
  orderId: number,
  buyer: Buyer,
  loadProvider = stripeSandbox,
): Promise<{ state: 'complete' | 'closed' } | { state: 'payment', grant: NativePaymentGrant } | null> {
  const progress = await orderPaymentProgress(orderId, buyer, loadProvider)
  if (!progress)
    return null
  if (progress.state === 'unpaid')
    return { state: 'payment', grant: progress.grant }
  return { state: progress.state === 'settled' ? 'complete' : 'closed' }
}

/** History offers the payment form only for eligible orders with unsettled Stripe payments. */
export async function resumableOrderPayments(orders: Array<Record<string, unknown>>): Promise<Set<number>> {
  const available = new Set<number>()
  if ('reason' in sandboxKeys())
    return available

  const eligible = orders.filter(order => order.requires_checkout_payment !== 0
    && (order.order_type === 'PICKUP' || order.order_type === 'DELIVERY') && !paymentBlock({
    tab_id: order.tab_id,
    status: order.status,
    total_amount: Number(order.total_amount) - Number(order.checkout_wallet_cents ?? 0),
    uuid: order.uuid,
  }))
  if (eligible.length === 0)
    return available

  const ids = eligible.map(order => Number(order.id))
  const walletOrders = new Set(eligible.filter(order => Number(order.checkout_wallet_cents ?? 0) > 0).map(order => Number(order.id)))
  const rows = await db.selectFrom('payments')
    .where('order_id', 'in', ids)
    .where('payment_provider', '=', 'stripe')
    .select(['order_id', 'status', 'transaction_id', 'provider_captured_at'])
    .execute()
  const seen = new Set<number>()
  const expired = new Set(eligible.filter(order => walletExpired(order.checkout_wallet_expires_at)).map(order => Number(order.id)))
  // Past its deadline an order can only be watched, while its bank debit clears.
  for (const id of ids) {
    if (!expired.has(id) || rows.some(row => Number(row.order_id) === id && row.status === 'processing'))
      available.add(id)
  }
  for (const row of rows) {
    const id = Number(row.order_id)
    if (seen.has(id) || !row.transaction_id || (row.status !== 'pending' && row.status !== 'processing')
      || (row.provider_captured_at && !walletOrders.has(id)))
      available.delete(id)
    seen.add(id)
  }
  return available
}

/** Reuse the stored Stripe intent when a buyer returns to their checkout. */
export async function preparePayment(
  orderId: number,
  buyer: CheckoutBuyer,
  loadProvider = stripeSandbox,
): Promise<PaymentSetup | null> {
  const order = await buyerOrder(orderId, buyer)
  if (!order)
    return null
  if (!['CANCELLED', 'REFUNDED'].includes(order.status) && await walletPaid(order))
    return { configured: false, publishableKey: '', paid: true, amountCents: 0, currency: order.currency }

  const block = paymentBlock(order)
  if (block)
    return unavailable(block, order)
  if (order.checkout_wallet_cents && await orderWalletCents(order.id) !== order.checkout_wallet_cents)
    return unavailable(t('payment_errors.wallet_unverified'), order)

  const payments = await db.selectFrom('payments')
    .where('order_id', '=', order.id)
    .where('payment_provider', '=', 'stripe')
    .select(['transaction_id', 'status', 'amount', 'currency'])
    .limit(2)
    .execute() as CheckoutPayment[]
  const payment = payments[0]
  if (payments.length > 1 || (payment && (refunded(payment.status) || !payment.transaction_id)))
    return unavailable(t('payment_errors.review'), order)
  if (!payment && walletExpired(order.checkout_wallet_expires_at))
    return unavailable(t('checkout.wallet_payment_expired'), order)

  const plan = await orderConnectPayment(order.id)
  if (plan && (!plan.uuid || (!isDestinationChargePlan(plan) && !isWalletTransferPlan(plan))
    || plan.cash_cents !== order.total_amount || plan.currency !== order.currency.toLowerCase()))
    return unavailable(t('payment_errors.allocation_review'), order)

  const provider = await loadProvider()
  if ('reason' in provider)
    return unavailable(provider.reason, order)

  let activePlan = plan
  let allowSepa = isOrderSepaEligible(order, activePlan)
  let allowWero = isOrderWeroEligible(order, activePlan, false)

  let intent: CheckoutIntent
  try {
    if (payment?.transaction_id) {
      intent = await provider.retrieve(payment.transaction_id)
    }
    else {
      if (activePlan) {
        if (!order.business_id)
          return unavailable(t('payment_errors.merchant_unavailable'), order)
        const eligibility = provider.destinationEligibility
          ? await provider.destinationEligibility(order.business_id, activePlan.business_connect_account_id, activePlan.stripe_account_id)
          : { ready: Boolean(await provider.destinationReady?.(order.business_id, activePlan.business_connect_account_id, activePlan.stripe_account_id)), weroEligible: false }
        if (!eligibility.ready)
          return unavailable(t('payment_errors.merchant_unavailable'), order)
        const parent = env.TIPAMI_STRIPE_EUR_WERO_CHECKOUT_CONFIGURATION
        const useWero = !activePlan.intent_started_at && !allowSepa && parent
          && isOrderWeroEligible(order, activePlan, eligibility.weroEligible, parent)
          && await supportsWeroCheckout(provider, activePlan.stripe_account_id, parent)
        if (!await claimConnectIntent(activePlan, useWero ? parent : undefined))
          return unavailable(t('payment_errors.attempt_review'), order)
        // Re-read after claim so retries always honor the originally persisted settlement choice.
        activePlan = await orderConnectPayment(order.id)
        if (!activePlan || (usesConnectedSettlement(activePlan) && !activePlan.wero_configuration))
          return unavailable(t('payment_errors.attempt_review'), order)
        allowSepa = isOrderSepaEligible(order, activePlan)
        allowWero = isOrderWeroEligible(order, activePlan, eligibility.weroEligible)
      }
      intent = await provider.create(order, activePlan, {
        sepaEligible: allowSepa,
        ...(allowWero ? { weroEligible: true } : {}),
      })
    }
  }
  catch (error) {
    reportProviderFailure('Could not prepare checkout with Stripe', error, { orderId: order.id, intentId: payment?.transaction_id ?? null })
    return unavailable(t('payment_errors.prepare_failed'), order)
  }

  if ((payment && (intent.id !== payment.transaction_id || payment.amount !== order.total_amount
    || payment.currency.toLowerCase() !== order.currency.toLowerCase())) || !intentMatches(intent, order, activePlan))
    return unavailable(t('payment_errors.mismatch'), order)

  // Stripe can advertise additional methods through its dashboard settings.
  // Narrow the same unstarted intent before handing its secret to the buyer.
  // Keep creation parameters stable so Stripe can replay older requests.
  if (provider.excludeMethods) {
    const unsupported = unsupportedCheckoutMethods(intent, allowSepa, allowWero)
    if (unsupported.length) {
      const revised = await provider.excludeMethods(intent.id, unsupported).catch((error) => {
        reportProviderFailure('Could not narrow the payment methods on an order intent', error, { orderId: order.id, intentId: intent.id, unsupported })
        return null
      })
      if (revised?.id === intent.id && intentMatches(revised, order, activePlan))
        intent = revised
    }
  }

  const funds = await checkedFunds(activePlan, intent, provider)
  const { current, paymentStatus, changed } = await db.transaction(async () => {
    const current = await buyerOrder(order.id, buyer)
    if (current && (current.total_amount !== order.total_amount || current.currency !== order.currency || current.revision !== order.revision))
      return { current, changed: true }

    // Retain the provider reference when cancellation wins the race so
    // operations can cancel the intent or refund a late capture.
    return { current, paymentStatus: await savePayment(order, intent, activePlan, funds) }
  }, sqliteWriteOptions())

  if (!current)
    return null
  if (['CANCELLED', 'REFUNDED', 'DELIVERED'].includes(current.status))
    return unavailable(t('payment_errors.closed'), current)
  if (changed)
    return unavailable(t('payment_errors.total_changed'), current)
  if (!paymentStatus || refunded(paymentStatus))
    return unavailable(t('payment_errors.review'), current)

  if (intent.status === 'succeeded' && order.checkout_wallet_cents && paymentStatus === 'processing')
    return unavailable(t('payment_errors.wallet_pending'), current)
  if (intent.status === 'succeeded')
    return { configured: false, publishableKey: '', paid: true, amountCents: order.total_amount, currency: order.currency }
  if (walletExpired(current.checkout_wallet_expires_at) && intent.status !== 'processing')
    return unavailable(t('checkout.wallet_payment_expired'), current)

  if (paymentStatus === 'succeeded' || paymentStatus === 'completed')
    return unavailable(t('payment_errors.already_recorded'), current)

  if (intent.status === 'processing') {
    const sepaDebit = processingSepaDebit(intent)
    return {
      configured: false,
      publishableKey: '',
      processing: true,
      ...(sepaDebit ? { sepaDebit: true } : {}),
      amountCents: order.total_amount,
      currency: order.currency,
      reason: sepaDebit ? t('checkout.sepa_processing') : t('checkout.payment_processing'),
    }
  }

  if (!intent.client_secret || !['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(intent.status))
    return unavailable(t('payment_errors.payment_closed'), order)

  if (unsupportedCheckoutMethods(intent, allowSepa, allowWero).length)
    return unavailable(t('payment_errors.prepare_failed'), current)

  const lastMethodType = intent.last_payment_error?.payment_method?.type
  const lastErrorCode = intent.last_payment_error?.code
  const bankDeclined = intent.status === 'requires_payment_method'
    && (
      (lastMethodType === 'ideal' && lastErrorCode === 'payment_method_customer_decline')
      || (lastMethodType === 'wero' && (lastErrorCode === 'payment_method_customer_decline' || lastErrorCode === 'payment_intent_authentication_failure' || lastErrorCode === 'payment_method_provider_decline' || lastErrorCode === 'payment_method_provider_timeout'))
    )
  const bankFailed = intent.status === 'requires_payment_method'
    && Boolean(intent.last_payment_error)
    && lastMethodType === 'sepa_debit'
  const hasBankRedirect = Boolean(intent.payment_method_types?.includes('ideal') || intent.payment_method_types?.includes('wero'))
  const hasWero = Boolean(intent.payment_method_types?.includes('wero'))
  return {
    configured: true,
    publishableKey: provider.publishableKey,
    clientSecret: intent.client_secret,
    ...('orderId' in buyer ? {} : { transactionId: intent.id }),
    paymentPreference: current.payment_preference === 'wallet' ? 'wallet' : 'card',
    ...(hasBankRedirect ? { bankRedirect: true } : {}),
    ...(hasWero ? { wero: true } : {}),
    ...(intent.payment_method_types?.includes('sepa_debit') ? { sepaDebit: true } : {}),
    ...(bankDeclined ? { bankDeclined: true } : {}),
    ...(bankFailed ? { bankFailed: true } : {}),
    amountCents: order.total_amount,
    currency: order.currency,
  }
}

/**
 * What the checkout should tell the customer before they commit.
 *
 * Called with no order, so the page can say what will happen before anything
 * has been created. A checkout that stays silent about being a sandbox until
 * after the button is pressed has told the person nothing useful.
 */
export function paymentNotice(): { configured: boolean, sandbox: boolean, message: string } {
  const keys = sandboxKeys()

  if ('reason' in keys) {
    return {
      configured: false,
      sandbox: false,
      message: t('payment_errors.notice_unconfigured'),
    }
  }

  if (stripeMode() === 'live')
    return { configured: true, sandbox: false, message: t('payment_errors.notice_live') }

  return {
    configured: true,
    sandbox: true,
    message: t('payment_errors.notice_test'),
  }
}

/**
 * The provider's fingerprint of the card or bank account behind an intent.
 *
 * Stripe gives every card number and IBAN one fingerprint, whichever customer
 * or account used it, so a buyer who signs up again with a fresh browser is
 * still recognisable by what they paid with. Read only from an intent whose
 * payment method was expanded (`retrieve` does); a bare id carries none.
 */
export function paymentInstrumentFingerprint(intent: Pick<CheckoutIntent, 'payment_method'>): string | null {
  const method = intent.payment_method
  if (!method || typeof method === 'string')
    return null
  const fingerprint = method.card?.fingerprint ?? method.sepa_debit?.fingerprint ?? null
  return typeof fingerprint === 'string' && fingerprint ? fingerprint.slice(0, 64) : null
}

/** Called inside the transaction that reconciles the provider's response. */
async function savePayment(
  order: CheckoutOrder,
  intent: CheckoutIntent,
  plan: OrderConnectPayment | undefined,
  funds: CheckedFunds | undefined,
): Promise<string | undefined> {
  let status: 'processing' | 'failed' | 'pending' | 'succeeded' = intent.status === 'processing' ? 'processing' : intent.status === 'canceled' ? 'failed' : 'pending'

  const existing = await db.selectFrom('payments')
    .where('transaction_id', '=', intent.id)
    .select(['id', 'order_id', 'payment_provider', 'status', 'provider_captured_at'])
    .executeTakeFirst()

  if (existing && (existing.order_id !== order.id || existing.payment_provider !== 'stripe' || refunded(existing.status)))
    return

  if (!existing && await db.selectFrom('payments').where('order_id', '=', order.id).where('payment_provider', '=', 'stripe').select('id').executeTakeFirst())
    return

  const capturedAt = existing?.provider_captured_at ?? (intent.status === 'succeeded' ? Date.now() : null)
  if (intent.status === 'succeeded') {
    status = 'processing'
    const fundsConfirmed = !plan || isWalletTransferPlan(plan)
      || (funds?.state === 'matched' && funds.credited && await recordConnectFunds(plan, funds))
    if (fundsConfirmed && (!order.checkout_wallet_cents || await captureOrderWalletCredit(order.id, order.checkout_wallet_cents)))
      status = 'succeeded'
  }

  const fingerprint = paymentInstrumentFingerprint(intent)
  if (existing) {
    // An older provider response can arrive after the payment settled.
    // An uncaptured processing bank debit (SEPA) can also fail back to requires_payment_method.
    const failedProcessing = existing.status === 'processing' && !existing.provider_captured_at
      && intent.status === 'requires_payment_method' && Boolean(intent.last_payment_error)
    if (!['pending', 'processing', 'failed'].includes(existing.status)
      || (existing.provider_captured_at && intent.status !== 'succeeded')
      || (status === 'pending' && existing.status !== 'pending' && !failedProcessing))
      return existing.status

    await db.updateTable('payments').set({ status, provider_captured_at: capturedAt, ...(fingerprint ? { payment_fingerprint: fingerprint } : {}) })
      .where('id', '=', existing.id).execute()
    if (failedProcessing && intent.last_payment_error?.payment_method?.type === 'sepa_debit')
      await reopenAfterRefusedDebit(order.id, order.scheduled_for)
  }
  else {
    await db.insertInto('payments').values({
      uuid: crypto.randomUUID(),
      order_id: order.id,
      customer_id: order.customer_id,
      amount: order.total_amount,
      currency: order.currency,
      method: 'creditCard',
      status,
      payment_provider: 'stripe',
      transaction_id: intent.id,
      provider_captured_at: capturedAt,
      payment_fingerprint: fingerprint,
      reference_number: '',
      notes: stripePaymentNote(),
    } as never).execute()

    await reconcileLateCancellationPayment(order.id)
  }

  if (status === 'succeeded' && plan && isWalletTransferPlan(plan))
    await queueWalletTransfer(plan)
  return status
}

/** Confirm only the sandbox intent already recorded for this buyer's order. */
export async function confirmPayment(
  transactionId: string,
  buyer: CheckoutBuyer,
  loadProvider = stripeSandbox,
): Promise<Confirmation> {
  const missing: Confirmation = { ok: false, status: 404, reason: t('payment_errors.missing') }
  if (!transactionId)
    return missing

  const payment = await db.selectFrom('payments')
    .where('transaction_id', '=', transactionId)
    .where('payment_provider', '=', 'stripe')
    .select(['order_id', 'status', 'amount', 'currency'])
    .executeTakeFirst() as { order_id: number | null, status: string, amount: number, currency: string } | undefined
  const order = payment && await buyerOrder(Number(payment.order_id), buyer)
  if (!order || !payment)
    return missing

  const closed: Confirmation = { ok: false, status: 409, reason: t('payment_errors.closed') }
  if (order.status === 'CANCELLED' || order.status === 'REFUNDED' || refunded(payment.status))
    return closed

  const provider = await loadProvider()
  if ('reason' in provider)
    return { ok: false, status: 422, reason: provider.reason }

  let intent: CheckoutIntent
  try {
    intent = await provider.retrieve(transactionId)
  }
  catch (error) {
    reportProviderFailure('Could not confirm an order payment with Stripe', error, { orderId: order.id, intentId: transactionId })
    return { ok: false, status: 502, reason: t('payment_errors.confirm_failed') }
  }

  const plan = await orderConnectPayment(order.id)
  if (intent.id !== transactionId || payment.amount !== order.total_amount
    || payment.currency.toLowerCase() !== order.currency.toLowerCase() || !intentMatches(intent, order, plan))
    return { ok: false, status: 422, reason: t('payment_errors.mismatch') }

  if (intent.status !== 'succeeded' && !(intent.status === 'processing' && !order.checkout_wallet_cents))
    return { ok: false, status: 422, reason: t('payment_errors.not_succeeded'), intentStatus: intent.status }

  const funds = await checkedFunds(plan, intent, provider)
  return await db.transaction(async () => {
    const current = await buyerOrder(order.id, buyer)
    if (!current)
      return missing
    if (current.status === 'CANCELLED' || current.status === 'REFUNDED')
      return closed

    const recorded = await db.selectFrom('payments').where('transaction_id', '=', transactionId).select('status').executeTakeFirst()
    if (!recorded || refunded(String(recorded.status)))
      return closed

    if (!intentMatches(intent, current, plan))
      return { ok: false, status: 422, reason: t('payment_errors.mismatch') }
    const status = await savePayment(current, intent, plan, funds)
    if (current.checkout_wallet_cents && status === 'processing')
      return { ok: false, status: 409, reason: t('payment_errors.wallet_pending'), walletPending: true }
    if (intent.status === 'processing') {
      if (status === 'processing')
        return processingSepaDebit(intent) ? { ok: true, processing: true, sepaDebit: true } : { ok: true, processing: true }
      return status === 'succeeded' || status === 'completed' ? { ok: true } : closed
    }
    // The buyer has paid even if Stripe has yet to expose the merchant's transfer and fee.
    return status === 'succeeded' || status === 'completed' || status === 'processing' ? { ok: true } : closed
  }, sqliteWriteOptions())
}

/** A signed Stripe event wakes reconciliation. Its snapshot never settles the ledger. */
export async function settleOrderPaymentEvent(
  intentId: string,
  metadata: Stripe.Metadata,
  loadProvider = stripeSandbox,
): Promise<boolean> {
  const orderId = Number(metadata.orderId)
  if (!Number.isSafeInteger(orderId) || orderId < 1 || !metadata.orderUuid || metadata.orderAdjustment || !/^pi_[a-z0-9]+$/i.test(intentId))
    return true

  const stored = await db.selectFrom('orders').where('id', '=', orderId).select(checkoutOrderFields)
    .executeTakeFirst() as CheckoutOrder | undefined
  const order = stored && await ownCharge(stored)
  const plan = order && await orderConnectPayment(order.id)
  if (!order || plan?.uuid !== metadata.tipamiConnectOrder || order.uuid !== metadata.orderUuid)
    return true

  const provider = await loadProvider()
  if ('reason' in provider)
    return false

  const intent = await provider.retrieve(intentId)
  if (intent.id !== intentId)
    return false

  const funds = await checkedFunds(plan, intent, provider)
  const reconciled = await db.transaction(async () => {
    const current = await db.selectFrom('orders').where('id', '=', order.id).select(checkoutOrderFields)
      .executeTakeFirst() as CheckoutOrder | undefined
    if (!current || current.uuid !== order.uuid)
      return true

    if (!plan) {
      // Direct checkout records the intent before sending its client secret.
      // An event from an intent superseded by an order change is obsolete.
      const payment = await db.selectFrom('payments').where('order_id', '=', order.id)
        .where('payment_provider', '=', 'stripe').where('transaction_id', '=', intentId).select('id').executeTakeFirst()
      if (!payment)
        return true
    }

    const charge = await ownCharge(current)
    if (!intentMatches(intent, charge, plan))
      return false

    const status = await savePayment(charge, intent, plan, funds)
    const closed = current.status === 'CANCELLED' || current.status === 'REFUNDED'
    return closed || (status !== undefined && (intent.status !== 'succeeded' || status === 'succeeded' || status === 'completed'))
  }, sqliteWriteOptions())
  if (reconciled)
    await publishTrackingChange(order.id)
  return reconciled
}
