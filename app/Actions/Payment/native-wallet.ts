import { db } from '@stacksjs/database/runtime'
import { customerIdsForBuyer } from '../Visitor/identity'
import type { CheckoutProvider } from './checkout'
import { preparePayment } from './checkout'
import { t } from '../Locale/translate'

/**
 * Native 1-tap Apple Pay / Google Pay / Stripe PaymentSheet session builder
 * for Craft iOS and Android screens, eliminating the conversion-killing system
 * browser redirect whenever native wallets are available on the device.
 */

export interface NativeSheetPayload {
  orderId: number
  clientSecret: string
  publishableKey: string
  merchantDisplayName: string
  appleMerchantId: string
  countryCode: string
  currencyCode: string
  totalCents: number
  lineItems: Array<{ label: string, amountCents: number }>
}

export async function prepareNativePaymentSheet(
  orderId: number,
  buyer: { visitorToken: string, userId: number | null },
  loadProvider?: () => Promise<CheckoutProvider | { reason: string }>,
): Promise<{ ok: true, sheet: NativeSheetPayload } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }> {
  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!order)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!order.customer_id || !customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: t('refusals.pay_not_allowed') }

  const business = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.id', '=', Number(order.business_id))
    .select(['businesses.name', 'markets.slug as market_slug'])
    .executeTakeFirst() as { name?: string, market_slug?: string } | undefined

  const setup = loadProvider
    ? await preparePayment(orderId, buyer, loadProvider)
    : await preparePayment(orderId, buyer)
  if (!setup)
    return { ok: false, status: 404, reason: t('refusals.order_not_found') }
  if (setup.paid)
    return { ok: false, status: 409, reason: setup.reason ?? 'This order is already paid.' }
  if (setup.processing)
    return { ok: false, status: 409, reason: setup.reason ?? 'This payment is already processing.' }
  if (!setup.configured || !setup.clientSecret || !setup.publishableKey)
    return { ok: false, status: 422, reason: setup.reason ?? 'Native card payment is not configured.' }

  const lineItems: Array<{ label: string, amountCents: number }> = [
    { label: String(business?.name ?? 'Food & Drink'), amountCents: Math.max(0, Number(order.subtotal_cents ?? 0) - Number(order.discount_amount ?? 0)) },
  ]
  if (Number(order.delivery_fee ?? 0) > 0)
    lineItems.push({ label: 'Delivery (100% to courier)', amountCents: Number(order.delivery_fee) })
  if (Number(order.priority_fee_cents ?? 0) > 0)
    lineItems.push({ label: 'Priority delivery', amountCents: Number(order.priority_fee_cents) })
  if (Number(order.service_fee_cents ?? 0) > 0)
    lineItems.push({ label: 'Tipami service fee', amountCents: Number(order.service_fee_cents) })
  if (Number(order.tax_amount ?? 0) > 0)
    lineItems.push({ label: 'Tax', amountCents: Number(order.tax_amount) })
  if (Number(order.tip_amount ?? 0) > 0)
    lineItems.push({ label: 'Courier tip', amountCents: Number(order.tip_amount) })
  if (Number(order.store_tip_cents ?? 0) > 0)
    lineItems.push({ label: 'Kitchen tip', amountCents: Number(order.store_tip_cents) })
  if (Number(order.loyalty_discount_cents ?? 0) > 0)
    lineItems.push({ label: 'Loyalty reward', amountCents: -Number(order.loyalty_discount_cents) })
  if (Number(order.checkout_wallet_cents ?? 0) > 0)
    lineItems.push({ label: 'Wallet credit', amountCents: -Number(order.checkout_wallet_cents) })

  const currencyCode = String(setup.currency ?? order.currency ?? 'usd').toUpperCase()
  return {
    ok: true,
    sheet: {
      orderId,
      clientSecret: setup.clientSecret,
      publishableKey: setup.publishableKey,
      merchantDisplayName: String(business?.name ?? 'Tipami'),
      appleMerchantId: process.env.APPLE_PAY_MERCHANT_ID || 'merchant.org.tipami.app',
      countryCode: business?.market_slug === 'nordrhein-westfalen' || currencyCode === 'EUR' ? 'DE' : 'US',
      currencyCode,
      totalCents: Number(setup.amountCents ?? order.total_amount ?? 0),
      lineItems,
    },
  }
}
