import type { DeliveryAddress } from '../Customer/address-registry'
import type { PricedLine } from './pricing'
import { isKitchenPaused } from '@stacksjs/commerce/kitchen-status'
import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database'
import { deliveryAddressLine, distanceToDestination, resolveDeliveryAddress } from '../Customer/delivery-destination'
import { generateDropoffPin, requiresDropoffPin } from '../Delivery/phone-mask'
import { tableTabForCode } from '../Dine/tables'
import { currentLocale, t } from '../Locale/translate'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'
import { getMarketplaceConfig } from '../Config/marketplace'
import { evaluateLineOffer, parseMerchantItemOffers } from '../../Shared/order-offers'
import type { OrderLoyaltyReward } from '../Loyalty/order-redemptions'
import { spendOrderLoyaltyReward } from '../Loyalty/order-redemptions'
import { activePass } from '../Loyalty/membership-pass'
import { previewCheckoutLoyaltyDiscount } from '../Loyalty/rewards'
import { captureOrderWalletCredit, reserveOrderWalletCredit, walletCreditBalance } from '../Loyalty/wallet-credit'
import { ledgerDescription } from '../Money/entry-description'
import { destinationIsReady } from '../Payment/merchant-connect'
import { orderConnectDestination, saveOrderConnectPayment } from '../Payment/order-connect'
import { queueWalletTransfer } from '../Payment/wallet-transfer'
import { MIN_STRIPE_CHARGE_CENTS, sandboxKeys } from '../Payment/sandbox'
import { customerForBuyer, customerIdsForBuyer, isVisitorToken } from '../Visitor/identity'
import { orderLedgerShares } from './ledger-shares'
import { menuAvailability } from './menu-availability'
import { ADVANCE_BOOKING_DAYS, immediateOrderState, isOrderTimeAvailable, kitchenPrepMinutes, MINUTE_MS, isSepaAdvanceEligible, orderSchedule, sepaAdvanceBookingEnabled } from './order-times'
import { lineQuantity, MAX_LINE_OPTIONS, MAX_LINE_QUANTITY } from './order-limits'
import { normalizePlacementKey, placementAttempt, placementFingerprint, savePlacementAttempt } from './placement-attempt'
import { beginCheckoutAttempt, failCheckoutAttempt, settleCheckoutAttempt } from './checkout-attempt'
import type { Promo } from './promo'
import { firstEstimateMinutes } from './arrival-window'
import { readPins, storedPins } from './pins'
import type { GroupForOrder, GroupViewer } from './group'
import type { GroupSettlement } from './group-settlement'
import type { VerifiedGroupPaymentIntent } from '../Payment/group-card'
import { paidGroupSettlement, recordGroupPayments, sameGroupMerchant, settlementMatches } from './group-settlement'
import { groupOrderLines, markGroupOrdered } from './group'
import type { PromoRejection } from './promo'
import { recordPromoRedemption, redeemPromo, resolvePromo } from './promo'
import { lineTotalCents, platformFeePercent, priceOrder, promoDiscount } from './pricing'
import { newTrackingCode } from './tracking-stream'
import { enqueueWalletCheckoutExpiry, walletCheckoutSeconds } from './wallet-checkout'
import { reportProviderFailure } from '../Payment/provider-error'

/**
 * Placing an order.
 *
 * The prices are read from the database rather than taken from the request.
 * That is the whole security model of a checkout: a client that can name a
 * price can name zero, and no amount of validation elsewhere recovers from
 * trusting it. The request says what was chosen; the server says what it costs.
 *
 * Writes the order, its lines, the modifiers as chosen, and the ledger rows
 * that record who is owed what. The ledger is written in the same call because
 * an order whose money is not attributed is an order nobody can pay out.
 */

export interface OrderRequestLine {
  productId: number
  quantity: number
  /** Modifier ids, which are looked up and priced here. */
  modifierIds?: number[]
  notes?: string
}

export interface PlaceOrderInput {
  businessSlug: string
  lines: OrderRequestLine[]
  fulfilment: 'delivery' | 'pickup' | 'dine_in'
  customerName?: string
  customerEmail?: string
  deliveryAddressId?: number
  deliveryAddressToken?: string
  tipCents?: number
  visitorToken?: unknown
  placementKey?: string
  expectedTotalCents?: number
  /** Provided by the API after verifying the buyer's bearer token. */
  userId?: number | null
  scheduledFor?: string | null
  tableCode?: string
  tabId?: number | null
  /** The tab's join secret, passed by the route from the cookie or `X-Tab-Secret`. */
  tabSecret?: string
  notes?: string
  /** 'door' or 'hand'. Read for delivery only. */
  dropoffOption?: 'door' | 'hand'
  /** For the courier: the gate code, which door. */
  deliveryInstructions?: string
  contactPhone?: string
  deliverySpeed?: 'standard' | 'priority'
  autonomousDelivery?: boolean
  giftMessage?: string
  /** Who a delivered gift is for. */
  giftRecipient?: string
  /** A tip for the kitchen, in cents. */
  storeTipCents?: number
  /** The restaurant's promo code, as typed. */
  promoCode?: string
  useLoyaltyReward?: boolean
  /** Where to leave it, where the entrance is and where to park, as the buyer pinned them. Untrusted until checked against the address. */
  pins?: unknown
  /** How the buyer means to pay: by card, or with the phone's wallet. */
  paymentPreference?: 'card' | 'wallet'
  /** The amount of Tipami credit the buyer selected, in the order currency's minor units. */
  walletCreditCents?: number
  /**
   * The group order being checked out. When it is given, the order's lines are
   * the group's own rows and `lines` is not read: see `groupOrderLines`.
   */
  groupCode?: string
}

type CheckoutPricing = ReturnType<typeof priceOrder> & { walletCreditAppliedCents?: number, cashDueCents?: number, loyaltyRewardAppliedCents?: number, autonomousDelivery?: boolean }

export type CheckoutQuotePricing = CheckoutPricing & { dropoffPinRequired?: boolean, walletCreditAvailableCents?: number, walletCreditUsableCents?: number, loyaltyRewardAvailableCents?: number }

export interface PlacedOrder {
  ok: true
  orderId: number
  trackingToken: string
  fulfilment: PlaceOrderInput['fulfilment']
  replayed?: true
  scheduledFor: string | null
  timeZone: string | null
  currency: string
  walletPaymentExpiresAt?: string
  pricing: CheckoutPricing
}

export interface RejectedOrder {
  ok: false
  reason: string
  code?: 'business_unavailable' | 'order_empty' | 'fulfilment_unavailable' | 'table_unavailable' | 'below_minimum' | 'menu_item_unavailable' | 'option_invalid' | 'address_unconfirmed' | 'address_outside_delivery' | 'market_orders_paused' | 'kitchen_paused' | 'order_closed' | 'order_time_unavailable' | 'order_attempt_conflict' | 'order_total_changed' | 'menu_item_time_unavailable' | 'promo_invalid' | 'loyalty_reward_unavailable' | 'group_unavailable' | 'destination_payment_unavailable' | 'wallet_credit_amount' | 'wallet_checkout_unavailable' | 'wallet_card_minimum' | 'line_quantity'
  /** Why a promo code was refused, when that is the reason. Kept server-side to pace code guessing. */
  promoRejection?: PromoRejection
}

interface PreparedOrder {
  ok: true
  business: Record<string, unknown>
  marketId: number | null
  lines: PricedLine[]
  pricing: ReturnType<typeof priceOrder> & { autonomousDelivery: boolean }
  currency: string
  tableId: number | null
  deliveryAddress: DeliveryAddress | null
  scheduledFor: string | null
  timeZone: string | null
  promo: Promo | null
  loyaltyReward: OrderLoyaltyReward | null
  /** The lines as asked for, which for a group order are the group's and not the request's. */
  requested: OrderRequestLine[]
  /** The group this order checks out, or null for an order of one. */
  groupId: number | null
  groupMembers: Map<string, { name: string, subtotalCents: number }>
  groupMemberKeys: string[]
  inclusiveTax: boolean
}

export async function previewOrder(input: PlaceOrderInput, now?: Date): Promise<{
  ok: true
  pricing: CheckoutQuotePricing
} | RejectedOrder> {
  const credit = input.walletCreditCents ?? 0
  if (!Number.isSafeInteger(credit) || credit < 0)
    return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }
  if (credit && input.fulfilment === 'dine_in')
    return { ok: false, reason: t('checkout.wallet_checkout_unavailable'), code: 'wallet_checkout_unavailable' }

  const cardCheckout = cardCheckoutFor(input)
  const prepared = await prepareOrder(input, cardCheckout && credit === 0, now, true)

  if (!prepared.ok)
    return prepared
  const pricing: CheckoutQuotePricing = {
    ...prepared.pricing,
    ...(prepared.loyaltyReward ? { loyaltyRewardAvailableCents: prepared.loyaltyReward.discountCents } : {}),
    ...(input.useLoyaltyReward && prepared.loyaltyReward ? { loyaltyRewardAppliedCents: prepared.loyaltyReward.discountCents } : {}),
  }
  if (input.fulfilment === 'dine_in')
    return { ok: true, pricing }

  const customers = await customerIdsForBuyer(input.visitorToken, input.userId)
  const available = await walletCreditBalance(customers, prepared.currency, Number(prepared.business.id))
  if (credit > available || credit > prepared.pricing.totalCents)
    return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }

  const totalCents = prepared.pricing.totalCents
  const dropoffPinRequired = input.fulfilment === 'delivery' && await requiresDropoffPin(totalCents, customers)
  const walletUsable = available > 0 && cardCheckout
  if (credit > 0 && !walletUsable)
    return { ok: false, reason: t('checkout.wallet_checkout_unavailable'), code: 'wallet_checkout_unavailable' }

  const usableCents = walletUsable
    ? available >= totalCents ? totalCents : Math.min(available, Math.max(0, totalCents - MIN_STRIPE_CHARGE_CENTS))
    : 0
  const cashDueCents = totalCents - credit
  if (credit > 0 && cashDueCents > 0 && cashDueCents < MIN_STRIPE_CHARGE_CENTS)
    return { ok: false, reason: t('checkout.wallet_card_minimum'), code: 'wallet_card_minimum' }

  return {
    ok: true,
    pricing: {
      ...pricing,
      ...(dropoffPinRequired ? { dropoffPinRequired } : {}),
      ...(available > 0 ? { walletCreditAvailableCents: available, walletCreditUsableCents: usableCents } : {}),
      ...(credit > 0 ? { walletCreditAppliedCents: credit, cashDueCents } : {}),
    },
  }
}

export async function placeOrder(input: PlaceOrderInput, now?: Date, checkDestination = destinationIsReady): Promise<PlacedOrder | RejectedOrder> {
  return await writeOrder(input, cardCheckoutFor(input), now, checkDestination)
}

export async function placePaidGroupOrder(
  code: string,
  host: GroupViewer,
  verify?: (id: string) => Promise<VerifiedGroupPaymentIntent | null>,
  checkDestination = destinationIsReady,
): Promise<PlacedOrder | RejectedOrder> {
  const paid = await paidGroupSettlement(code, host, verify)
  if (!paid)
    return { ok: false, reason: t('group_order.split_locked'), code: 'group_unavailable' }
  if (paid.previous)
    return paid.previous
  return writeOrder(paid.input, true, undefined, checkDestination, paid.settlement)
}

function cardCheckoutFor(input: PlaceOrderInput): boolean {
  return input.fulfilment !== 'dine_in' && !('reason' in sandboxKeys())
}

class WalletReservationLost extends Error {}
class LoyaltyRewardLost extends Error {}

function loyaltyRewardUnavailable(): RejectedOrder {
  return { ok: false, reason: t('tipami_features.checkout_loyalty_unavailable'), code: 'loyalty_reward_unavailable' }
}

/** The demo seeder uses checkout pricing and accounting without opening Stripe checkout. */
export async function placeDemoOrder(input: PlaceOrderInput, now: Date): Promise<PlacedOrder | RejectedOrder> {
  return await writeOrder(input, false, now)
}

/**
 * Placement, recorded as a checkout attempt when the buyer sent a placement
 * key (see ./checkout-attempt.ts): begun before the write, settled inside it,
 * failed when placement refuses or throws.
 */
async function writeOrder(input: PlaceOrderInput, cardCheckout: boolean, now?: Date, checkDestination = destinationIsReady, settlement?: GroupSettlement): Promise<PlacedOrder | RejectedOrder> {
  const key = normalizePlacementKey(input.placementKey)
  if (!key || (!input.userId && !isVisitorToken(input.visitorToken)))
    return await writeOrderOnce(input, cardCheckout, now, checkDestination, settlement)

  const fingerprint = placementFingerprint(input)
  const owner = await customerForBuyer(input.visitorToken, input.userId, input.customerName)
  if (owner === null)
    return { ok: false, reason: t('checkout.buyer_session_required') }
  if (await beginCheckoutAttempt(key, input, owner, fingerprint) === 'conflict')
    return { ok: false, reason: t('checkout.attempt_conflict'), code: 'order_attempt_conflict' }

  let result: PlacedOrder | RejectedOrder
  try {
    result = await writeOrderOnce(input, cardCheckout, now, checkDestination, settlement)
  }
  catch (error) {
    await failCheckoutAttempt(key, fingerprint, 'placement_error', t('checkout.could_not_place')).catch(() => {})
    throw error
  }
  if (!result.ok)
    await failCheckoutAttempt(key, fingerprint, result.code ?? 'placement_refused', result.reason)
  else if (result.replayed)
    await settleCheckoutAttempt(key, owner, fingerprint, result.orderId)
  return result
}

async function writeOrderOnce(input: PlaceOrderInput, cardCheckout: boolean, now?: Date, checkDestination = destinationIsReady, settlement?: GroupSettlement): Promise<PlacedOrder | RejectedOrder> {
  const credit = input.walletCreditCents ?? 0
  if (!Number.isSafeInteger(credit) || credit < 0)
    return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }

  const key = normalizePlacementKey(input.placementKey)
  if ((input.placementKey !== undefined || credit > 0 || input.useLoyaltyReward) && !key)
    return { ok: false, reason: t('checkout.invalid_attempt') }
  if ((credit > 0 || input.useLoyaltyReward) && (!Number.isSafeInteger(input.expectedTotalCents) || Number(input.expectedTotalCents) < 0))
    return { ok: false, reason: t('checkout.total_changed'), code: 'order_total_changed' }
  if (key && !input.userId && !isVisitorToken(input.visitorToken))
    return { ok: false, reason: t('checkout.buyer_session_required') }
  const fingerprint = key ? placementFingerprint(input) : null

  const destination = cardCheckout ? await orderConnectDestination(input.businessSlug) : undefined
  if (destination && key && fingerprint) {
    const attempt = await placementAttempt(key, input, fingerprint)
    if (attempt === 'conflict')
      return { ok: false, reason: t('checkout.attempt_conflict'), code: 'order_attempt_conflict' }
    if (attempt)
      return attempt
  }

  // Stripe is checked outside the write transaction. The association is checked
  // again inside it to keep an order from using a destination that changed.
  const destinationReady = destination
    ? await checkDestination(destination.businessId, destination.id, destination.stripeAccountId).catch((error) => {
      reportProviderFailure('Could not check the merchant Stripe account before placing an order', error, { businessId: destination.businessId, stripeAccountId: destination.stripeAccountId })
      return false
    })
    : false

  return await db.transaction(async (): Promise<PlacedOrder | RejectedOrder> => {
    if (key && fingerprint) {
      const attempt = await placementAttempt(key, input, fingerprint)
      if (attempt === 'conflict')
        return { ok: false, reason: t('checkout.attempt_conflict'), code: 'order_attempt_conflict' }
      if (attempt)
        return attempt
    }
    if (credit && !cardCheckout)
      return { ok: false, reason: t('checkout.wallet_checkout_unavailable'), code: 'wallet_checkout_unavailable' }

    const prepared = await prepareOrder(input, cardCheckout && credit === 0, now, false, settlement)

    if (!prepared.ok)
      return prepared

    const { business, marketId, lines, pricing, currency, tableId, deliveryAddress, scheduledFor, timeZone, promo, loyaltyReward, requested, groupId } = prepared
    const redemption = input.useLoyaltyReward ? loyaltyReward : null

    if (input.expectedTotalCents !== undefined && input.expectedTotalCents !== pricing.totalCents)
      return { ok: false, reason: t('checkout.total_changed'), code: 'order_total_changed' }

    const requiresPayment = cardCheckout && pricing.totalCents > 0
    const paymentDestination = requiresPayment ? await orderConnectDestination(input.businessSlug) : undefined
    // All diners agreed to the same merchant before any cards were issued.
    if (settlement && !sameGroupMerchant(settlement.merchantDestination, paymentDestination))
      return { ok: false, reason: t('checkout.destination_payment_unavailable'), code: 'destination_payment_unavailable' }
    if (settlement && !await settlementMatches(settlement, groupQuote(input, prepared)))
      return { ok: false, reason: t('checkout.total_changed'), code: 'order_total_changed' }
    if (requiresPayment && (destination || paymentDestination)
      && (!destinationReady || !destination || !paymentDestination || paymentDestination.id !== destination.id
        || paymentDestination.stripeAccountId !== destination.stripeAccountId
        || paymentDestination.country !== destination.country
        || paymentDestination.businessId !== Number(business.id)))
      return { ok: false, reason: t('checkout.destination_payment_unavailable'), code: 'destination_payment_unavailable' }

    const cashDueCents = pricing.totalCents - credit
    if (credit > 0) {
      const buyers = await customerIdsForBuyer(input.visitorToken, input.userId)
      if (cashDueCents < 0 || credit > await walletCreditBalance(buyers, currency, Number(business.id)))
        return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }
      if (cashDueCents > 0 && cashDueCents < MIN_STRIPE_CHARGE_CENTS)
        return { ok: false, reason: t('checkout.wallet_card_minimum'), code: 'wallet_card_minimum' }
    }

    // A bank debit takes days to confirm, so an order that can be paid by one
    // has no deadline.
    const reserves = credit > 0 || ((promo !== null || redemption !== null) && requiresPayment && !settlement
      && !(sepaAdvanceBookingEnabled(currency) && isSepaAdvanceEligible(scheduledFor)))
    const walletExpiresAt = reserves && cashDueCents > 0 ? Date.now() + walletCheckoutSeconds * 1000 : null
    const customerId = await customerForBuyer(input.visitorToken, input.userId, input.customerName)
    const pinRequired = input.fulfilment === 'delivery'
      && await requiresDropoffPin(pricing.totalCents, await customerIdsForBuyer(input.visitorToken, input.userId))
    if ((key || requiresPayment || pinRequired) && customerId === null)
      return { ok: false, reason: t('checkout.buyer_session_required') }

    // The last use of a code can be taken between the quote and the order.
    if (promo && !await redeemPromo(promo.couponId))
      return { ok: false, reason: t('checkout.promo_used_up'), code: 'promo_invalid' }

    const trackingToken = newTrackingCode()
    const uuid = crypto.randomUUID()
    const delivered = input.fulfilment === 'delivery'
    const pins = readPins(input.pins, deliveryAddress)

    await db.insertInto('orders').values({
      uuid,
      business_id: Number(business.id),
      market_id: marketId,
      status: 'PENDING',
      order_type: input.fulfilment.toUpperCase(),
      merchant_delivery: delivered ? Number(pricing.merchantDelivery) : null,
      subtotal_cents: pricing.subtotalCents,
      tax_amount: pricing.taxCents,
      delivery_fee: pricing.deliveryFeeCents,
      service_fee_cents: pricing.serviceFeeCents,
      membership_waived_cents: pricing.membershipSavingsCents,
      tip_amount: pricing.tipCents,
      total_amount: pricing.totalCents,
      discount_amount: pricing.discountCents,
      coupon_id: promo?.couponId ?? null,
      applied_coupon_id: promo ? String(promo.couponId) : null,
      store_tip_cents: pricing.storeTipCents,
      currency,
      delivery_address: deliveryAddress ? deliveryAddressLine(deliveryAddress) : '',
      delivery_latitude: deliveryAddress?.latitude ?? null,
      delivery_longitude: deliveryAddress?.longitude ?? null,
      special_instructions: input.notes ?? '',
      // The courier's half of the order. Blank on anything nobody carries.
      dropoff_option: pinRequired || (delivered && input.dropoffOption === 'hand') ? 'hand' : 'door',
      delivery_instructions: delivered
        ? [input.autonomousDelivery ? '[Autonomous delivery]' : '', input.deliveryInstructions ?? ''].filter(Boolean).join(' ').slice(0, 500)
        : '',
      contact_phone: delivered ? input.contactPhone ?? '' : '',
      delivery_speed: delivered && input.deliverySpeed === 'priority' ? 'priority' : 'standard',
      priority_fee_cents: pricing.priorityFeeCents,
      gift_message: input.giftMessage ?? '',
      gift_recipient: delivered ? input.giftRecipient ?? '' : '',
      dropoff_pin_latitude: pins.dropoff?.latitude ?? null,
      dropoff_pin_longitude: pins.dropoff?.longitude ?? null,
      delivery_pins: storedPins(pins),
      payment_preference: input.paymentPreference === 'wallet' ? 'wallet' : 'card',
      requires_checkout_payment: Number(requiresPayment),
      checkout_wallet_cents: credit,
      checkout_wallet_expires_at: walletExpiresAt,
      tracking_token: trackingToken,
      scheduled_for: scheduledFor,
      customer_id: customerId,
      table_id: tableId,
      tab_id: tableId === null ? null : input.tabId,
      group_order_id: groupId,
      estimated_delivery_time: String(readyInMinutes(business, pricing, input.fulfilment, input.deliverySpeed)),
    } as never).executeTakeFirst()

    const order = await db.selectFrom('orders').where('uuid', '=', uuid).select(['id']).executeTakeFirst() as { id: number }
    const orderId = Number(order.id)

    if (pinRequired) {
      await db.updateTable('orders')
        .set({ dropoff_pin_code: generateDropoffPin(orderId) } as never)
        .where('id', '=', orderId)
        .execute()
    }

    if (promo)
      await recordPromoRedemption(promo.couponId, orderId, customerId, input.userId ?? null)

    if (redemption && !await spendOrderLoyaltyReward(orderId, redemption))
      throw new LoyaltyRewardLost()

    if (credit > 0) {
      const buyer = { visitorToken: input.visitorToken, userId: input.userId ?? null }
      if (await reserveOrderWalletCredit(orderId, buyer, credit) !== credit
        || (cashDueCents === 0 && !await captureOrderWalletCredit(orderId, credit)))
        throw new WalletReservationLost()
    }

    if (settlement)
      await recordGroupPayments(orderId, settlement)
    await writeLines(orderId, lines, requested)
    // Placed, so the group is closed: nobody adds a dish to an order the
    // kitchen already has, and the link now says so.
    if (groupId !== null)
      await markGroupOrdered(groupId)
    await writeLedger(orderId, Number(business.id), pricing, currency, credit)
    if (paymentDestination) {
      const plan = await saveOrderConnectPayment(orderId, paymentDestination, currency, pricing, credit)
      if (settlement || (credit > 0 && cashDueCents === 0))
        await queueWalletTransfer(plan)
    }
    if (walletExpiresAt !== null)
      await enqueueWalletCheckoutExpiry(orderId)

    const placed: PlacedOrder = {
      ok: true, orderId, trackingToken, fulfilment: input.fulfilment, currency, scheduledFor, timeZone,
      pricing: {
        ...pricing,
        ...(credit > 0 ? { walletCreditAppliedCents: credit, cashDueCents } : {}),
        ...(redemption ? { loyaltyRewardAppliedCents: redemption.discountCents } : {}),
      },
      ...(walletExpiresAt !== null ? { walletPaymentExpiresAt: new Date(walletExpiresAt).toISOString() } : {}),
    }
    if (key && fingerprint) {
      await savePlacementAttempt(key, fingerprint, placed)
      await settleCheckoutAttempt(key, Number(customerId), fingerprint, orderId)
    }
    return placed
  }, sqliteWriteOptions()).catch((error: unknown): RejectedOrder => {
    if (error instanceof WalletReservationLost)
      return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }
    if (error instanceof LoyaltyRewardLost)
      return loyaltyRewardUnavailable()
    throw error
  })
}

/** Internal only. Member identities never form part of the public quote. */
export async function priceGroupSplit(input: PlaceOrderInput) {
  const prepared = await prepareOrder(input, true)
  if (!prepared.ok)
    return prepared
  return groupQuote(input, prepared)
}

function groupQuote(input: PlaceOrderInput, prepared: PreparedOrder) {
  const { groupMembers, pricing, currency, inclusiveTax } = prepared
  const { deliveryAddress, scheduledFor, timeZone, business, marketId } = prepared
  // Copy the resolved destination, never the address proof, visitor token or
  // raw pin input. Only the host can recover these choices from the split.
  const checkout = {
    businessSlug: input.businessSlug,
    businessName: String(business.name),
    marketId,
    currency,
    pricing,
    inclusiveTax,
    fulfilment: input.fulfilment,
    scheduledFor,
    timeZone,
    notes: input.notes,
    customerName: input.customerName,
    giftMessage: input.giftMessage,
    storeTipCents: pricing.storeTipCents,
    tipCents: pricing.tipCents,
    promoCode: input.promoCode,
    useLoyaltyReward: input.useLoyaltyReward,
    ...(deliveryAddress ? {
      address: {
        line: deliveryAddress.line, city: deliveryAddress.city, postalCode: deliveryAddress.postalCode,
        latitude: deliveryAddress.latitude, longitude: deliveryAddress.longitude,
      },
      deliveryAddressId: input.deliveryAddressId,
      pins: readPins(input.pins, deliveryAddress),
      deliverySpeed: input.deliverySpeed,
      autonomousDelivery: pricing.autonomousDelivery,
      dropoffOption: input.dropoffOption,
      deliveryInstructions: input.deliveryInstructions,
      contactPhone: input.contactPhone,
      giftRecipient: input.giftRecipient,
    } : {}),
  }
  const items = prepared.lines.map((line, i) => ({
    memberKey: prepared.groupMemberKeys[i]!,
    item: { ...line, notes: prepared.requested[i]?.notes ?? '' },
  }))
  const placeBy = scheduledFor
    ? (parseSqlDateTime(scheduledFor)?.valueOf() ?? Number.NaN) - Math.max(1, kitchenPrepMinutes(business) * MINUTE_MS)
    : null
  return { ok: true as const, groupMembers, pricing, currency, inclusiveTax, checkout, items, placeBy }
}

/** One validation and pricing path for the checkout preview and the saved order. */
async function prepareOrder(input: PlaceOrderInput, cardCheckout: boolean, now?: Date, includeLoyaltyReward = false, settlement?: GroupSettlement): Promise<PreparedOrder | RejectedOrder> {
  const seller = await orderSeller(input.businessSlug)
  if (!seller.ok)
    return seller
  const { business, market } = seller

  const lines = await requestedLines(input, business, now, settlement)
  if (!lines.ok)
    return lines
  const { requested, group } = lines

  const table = await orderTable(input, business)
  if (!table.ok)
    return table
  const { tableId } = table

  const at = now ?? new Date()
  const marketClock = marketTimezone(market?.timezone)
  const schedule = await orderTiming(input, business, market, marketClock, at)
  if (!schedule.ok)
    return schedule
  const { scheduledFor, timeZone } = schedule

  const serviceTime = parseSqlDateTime(scheduledFor) ?? at
  const availability = await menuAvailability(Number(business.id), localTime(serviceTime, marketClock))
  const priced = await priceLines(Number(business.id), requested, availability.available)
  if ('reason' in priced)
    return { ok: false, ...priced }

  const destination = await orderDestination(input, business, market, settlement)
  if (!destination.ok)
    return destination
  const { deliveryAddress, distanceMeters } = destination

  // Checked against the food as priced here, never against a subtotal the
  // request claims: a code with a minimum is a code about the real bill.
  const subtotalCents = priced.lines.reduce((sum, line) => sum + lineTotalCents(line), 0)
  const discounts = await orderDiscounts(input, business, subtotalCents, at, marketClock, deliveryAddress, includeLoyaltyReward)
  if (!discounts.ok)
    return discounts
  const { promo, loyaltyReward } = discounts

  const marketplaceConfig = await getMarketplaceConfig()
  const currency = String(market?.currency ?? 'usd')

  const pass = input.userId && marketplaceConfig.features.membershipPass !== false
    ? await activePass(input.userId, at.valueOf())
    : null

  const { itemDealsDiscountCents, groupMembers } = itemDealsAndShares(business, priced.lines, requested, group, pass)

  const autonomousRequested = Boolean(input.autonomousDelivery && input.fulfilment === 'delivery' && marketplaceConfig.autonomousDelivery.enabled)
  const effectiveTipCents = autonomousRequested && marketplaceConfig.autonomousDelivery.zeroTipWhenMatched ? 0 : input.tipCents

  const pricing = {
    ...priceOrder({
      lines: priced.lines,
      fulfilment: input.fulfilment,
      distanceMeters,
      taxRatePercent: Number(market?.default_tax_rate ?? 0),
      taxMode: String(market?.tax_mode ?? 'exclusive') as 'inclusive' | 'exclusive',
      platformFeePercent: platformFeePercent(),
      tipCents: effectiveTipCents,
      merchantDelivery: Number(business.self_delivery) === 1,
      deliverySpeed: input.deliverySpeed,
      // A dine-in tab tips its staff when the bill is paid, not per round.
      storeTipCents: input.fulfilment === 'dine_in' ? 0 : input.storeTipCents,
      discount: promo?.discount ?? null,
      loyaltyDiscountCents: input.useLoyaltyReward ? loyaltyReward?.discountCents : undefined,
      itemDealsDiscountCents,
      passWaiver: pass
        ? {
            active: true,
            minOrderCents: marketplaceConfig.membershipPass.minOrderCents,
            waiveServiceFee: pass.waiveServiceFee,
            serviceFeeDiscountPercent: marketplaceConfig.membershipPass.serviceFeeDiscountPercent,
            waivePriorityFee: pass.waivePriorityFee,
          }
        : undefined,
      minimumOrderCents: Number(business.minimum_order_cents ?? 0),
    }),
    autonomousDelivery: autonomousRequested,
  }

  if (pricing.belowMinimum) {
    const minimum = new Intl.NumberFormat(currentLocale(), { style: 'currency', currency })
      .format(Number(business.minimum_order_cents) / 100)

    return { ok: false, reason: t('order_errors.delivery_minimum', { business: String(business.name), minimum }), code: 'below_minimum' }
  }

  if (cardCheckout && pricing.totalCents > 0 && pricing.totalCents < MIN_STRIPE_CHARGE_CENTS)
    return { ok: false, reason: t('checkout.card_minimum') }

  return {
    ok: true, business, marketId: market ? Number(market.id) : null, lines: priced.lines,
    pricing, currency, tableId, deliveryAddress, scheduledFor, timeZone, promo,
    loyaltyReward, requested, groupId: group?.groupId ?? null, groupMembers, groupMemberKeys: group?.memberKeys ?? [], inclusiveTax: market?.tax_mode === 'inclusive',
  }
}

type Row = Record<string, unknown>

/** The business taking the order and its market, if it may take one at all. */
async function orderSeller(slug: string): Promise<{ ok: true, business: Row, market: Row | undefined } | RejectedOrder> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    // A listing taken down cannot take an order, the same as it cannot be
    // found. Curation that stops at the search page is not curation.
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Row | undefined

  if (!business)
    return { ok: false, reason: t('order_errors.business_unlisted'), code: 'business_unavailable' }

  // The listing half of the app cannot sell. A real business copied from open
  // data has agreed to nothing, and this is the last place that can be
  // enforced rather than assumed by a hidden button.
  if (Number(business.is_partner) !== 1)
    return { ok: false, reason: t('order_errors.business_not_partner'), code: 'business_unavailable' }

  const market = await db.selectFrom('markets')
    .where('id', '=', Number(business.market_id))
    .selectAll()
    .executeTakeFirst() as Row | undefined

  if (Number(market?.orders_paused) === 1)
    return { ok: false, reason: t('checkout.market_orders_paused'), code: 'market_orders_paused' }

  return { ok: true, business, market }
}

/**
 * The lines this order is for.
 *
 * A group order's lines are the group's. The request names the group and
 * nothing else about it. What the others chose is read from their own rows,
 * so the person checking out cannot add to, drop or reprice somebody else's
 * lunch by editing what their browser sends, and only the person who started
 * the group can check it out.
 */
async function requestedLines(input: PlaceOrderInput, business: Row, now: Date | undefined, settlement: GroupSettlement | undefined): Promise<{ ok: true, requested: OrderRequestLine[], group: GroupForOrder | null } | RejectedOrder> {
  let requested = input.lines ?? []
  let group: GroupForOrder | null = null
  if (input.groupCode) {
    if (input.fulfilment === 'dine_in')
      return { ok: false, reason: t('group_order.not_here'), code: 'group_unavailable' }

    const answer = await groupOrderLines(input.groupCode, Number(business.id), { visitorToken: input.visitorToken, userId: input.userId ?? null }, (now ?? new Date()).valueOf(), settlement?.groupId)
    if (!answer.ok)
      return { ok: false, reason: answer.reason, code: 'group_unavailable' }

    requested = answer.group.lines
    group = answer.group
  }

  if (!requested.length)
    return { ok: false, reason: t('order_errors.empty'), code: 'order_empty' }

  return { ok: true, requested, group }
}

/** Whether the business offers this fulfilment, and for dine-in the table the tab is at. */
async function orderTable(input: PlaceOrderInput, business: Row): Promise<{ ok: true, tableId: number | null } | RejectedOrder> {
  const capability = {
    delivery: Number(business.offers_delivery) === 1,
    pickup: Number(business.offers_pickup) === 1,
    dine_in: Number(business.offers_dine_in) === 1,
  }[input.fulfilment]

  if (!capability)
    return { ok: false, reason: t(`order_errors.no_${input.fulfilment}`, { business: String(business.name) }), code: 'fulfilment_unavailable' }

  if (input.fulfilment !== 'dine_in')
    return { ok: true, tableId: null }

  if ((input.scheduledFor ?? null) !== null)
    return { ok: false, reason: t('checkout.order_time_unavailable'), code: 'order_time_unavailable' }

  const table = await tableTabForCode(input.tableCode ?? '', Number(input.tabId), input.tabSecret ?? '')

  if (!table || table.businessId !== Number(business.id))
    return { ok: false, reason: t('order_errors.table_rescan'), code: 'table_unavailable' }

  return { ok: true, tableId: table.tableId }
}

/** Whether the kitchen takes the order now, or at the time asked for, and in which time zone. */
async function orderTiming(input: PlaceOrderInput, business: Row, market: Row | undefined, marketClock: string, at: Date): Promise<{ ok: true, scheduledFor: string | null, timeZone: string | null } | RejectedOrder> {
  const scheduledFor = input.scheduledFor ?? null
  const pausedUntil = business.orders_paused_until ? String(business.orders_paused_until) : null
  if (input.fulfilment !== 'dine_in' && pausedUntil && isKitchenPaused(pausedUntil, at)) {
    const checkMs = scheduledFor ? parseSqlDateTime(scheduledFor)?.valueOf() ?? Number.NaN : at.getTime()
    const untilMs = parseSqlDateTime(pausedUntil)?.valueOf() ?? Number.NaN
    if (!Number.isFinite(checkMs) || checkMs <= untilMs)
      return { ok: false, reason: t('checkout.kitchen_paused', { business: String(business.name) }), code: 'kitchen_paused' }
  }

  if (input.fulfilment === 'dine_in')
    return { ok: true, scheduledFor, timeZone: null }

  const maxBookingDays = sepaAdvanceBookingEnabled(market?.currency) ? ADVANCE_BOOKING_DAYS : undefined
  const schedule = await orderSchedule(Number(business.id), marketClock, kitchenPrepMinutes(business), maxBookingDays)

  if (scheduledFor !== null) {
    if (!isOrderTimeAvailable(schedule, scheduledFor, at))
      return { ok: false, reason: t('checkout.order_time_unavailable'), code: 'order_time_unavailable' }
  }
  else if (immediateOrderState(schedule, at) === 'closed') {
    return { ok: false, reason: t('checkout.order_closed'), code: 'order_closed' }
  }

  return { ok: true, scheduledFor, timeZone: schedule.timeZone }
}

/** For a delivery, the confirmed address and how far it is, inside the business's radius. */
async function orderDestination(input: PlaceOrderInput, business: Row, market: Row | undefined, settlement: GroupSettlement | undefined): Promise<{ ok: true, deliveryAddress: DeliveryAddress | null, distanceMeters: number } | RejectedOrder> {
  if (input.fulfilment !== 'delivery')
    return { ok: true, deliveryAddress: null, distanceMeters: 0 }

  const marketSlug = String(market?.slug ?? '')
  if (Number(market?.is_active) !== 1 || !marketSlug)
    return { ok: false, reason: t('checkout.address_lookup_unavailable') }

  // An address proof is short-lived. The frozen address was verified for
  // this host and market before collection. Recheck the service area below.
  const deliveryAddress = settlement && !input.deliveryAddressId && settlement.checkout.marketId === Number(market?.id)
    ? settlement.checkout.address ?? null
    : await resolveDeliveryAddress(input, marketSlug)

  if (!deliveryAddress)
    return { ok: false, reason: t('checkout.address_unconfirmed'), code: 'address_unconfirmed' }

  const distanceMeters = distanceToDestination(business, deliveryAddress)
  if (distanceMeters === null)
    return { ok: false, reason: t('checkout.address_lookup_unavailable') }

  if (distanceMeters > Number(business.delivery_radius_meters ?? 0))
    return {
      ok: false, code: 'address_outside_delivery',
      reason: t('checkout.address_outside_delivery', { business: String(business.name) }),
    }

  return { ok: true, deliveryAddress, distanceMeters }
}

/** The promo code and the loyalty reward this order may use, checked against the priced subtotal. */
async function orderDiscounts(
  input: PlaceOrderInput,
  business: Row,
  subtotalCents: number,
  at: Date,
  marketClock: string,
  deliveryAddress: DeliveryAddress | null,
  includeLoyaltyReward: boolean,
): Promise<{ ok: true, promo: Promo | null, loyaltyReward: OrderLoyaltyReward | null } | RejectedOrder> {
  // A code's per-customer limit is read across everything that is this buyer.
  const promoBuyer = input.promoCode
    ? {
        customerIds: await customerIdsForBuyer(input.visitorToken, input.userId),
        userId: input.userId ?? null,
        deliveryAddress: deliveryAddress ? deliveryAddressLine(deliveryAddress) : null,
      }
    : undefined
  const promoAnswer = await resolvePromo(input.promoCode, Number(business.id), subtotalCents, at, marketClock, promoBuyer)
  if (!promoAnswer.ok)
    return { ok: false, reason: promoAnswer.reason, code: 'promo_invalid', promoRejection: promoAnswer.rejection }

  let loyaltyReward: OrderLoyaltyReward | null = null
  if ((includeLoyaltyReward || input.useLoyaltyReward) && Number(business.loyalty_target_stamps) > 0) {
    const offer = await previewCheckoutLoyaltyDiscount(input.businessSlug, { visitorToken: input.visitorToken, userId: input.userId ?? null }, subtotalCents)
    const discount = promoAnswer.promo?.discount ?? null
    if (offer.cardId && (!discount || offer.allowStackingWithPromos)) {
      const discountCents = Math.min(offer.discountCents, subtotalCents - promoDiscount(subtotalCents, discount))
      if (discountCents > 0)
        loyaltyReward = { cardId: offer.cardId, stamps: offer.targetStamps, discountCents }
    }
  }
  if (input.useLoyaltyReward && !loyaltyReward)
    return loyaltyRewardUnavailable()

  return { ok: true, promo: promoAnswer.promo, loyaltyReward }
}

/**
 * What the merchant's item deals take off the food, and for a group order
 * each member's share of it after their deals.
 *
 * Pricing only: the badge text is the menu's business, not the order's.
 */
function itemDealsAndShares(
  business: Row,
  lines: PricedLine[],
  requested: OrderRequestLine[],
  group: GroupForOrder | null,
  pass: unknown,
): { itemDealsDiscountCents: number, groupMembers: PreparedOrder['groupMembers'] } {
  const itemOffers = parseMerchantItemOffers(business.features_json)
  const groupMembers: PreparedOrder['groupMembers'] = new Map()
  let itemDealsDiscountCents = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const req = requested[i]
    if (!line || !req)
      continue
    const offer = itemOffers.get(Number(req.productId))
    const total = lineTotalCents(line)
    const unitCents = Math.round(total / Math.max(1, line.quantity))
    const savings = offer && (!offer.memberExclusive || pass)
      ? evaluateLineOffer(unitCents, line.quantity, offer).savingsCents
      : 0
    itemDealsDiscountCents += savings
    if (group) {
      const key = group.memberKeys[i]!
      const member = groupMembers.get(key) ?? { name: group.names[i]!, subtotalCents: 0 }
      member.subtotalCents += total - savings
      groupMembers.set(key, member)
    }
  }
  return { itemDealsDiscountCents, groupMembers }
}


/**
 * Look up every product and modifier named, and price them from the database.
 *
 * Also the validation pass: an item from another business, a modifier from
 * another item, or an unavailable option all fail here rather than becoming a
 * cheaper order.
 */
export async function priceLines(
  businessId: number,
  requested: OrderRequestLine[],
  available: (id: number, categoryId: number) => boolean,
): Promise<{ lines: PricedLine[] } | Pick<RejectedOrder, 'reason' | 'code'>> {
  const price = await prepareLinePricing(businessId, requested, available)
  const lines: PricedLine[] = []
  for (const line of requested) {
    const result = price(line)
    if ('reason' in result)
      return result
    lines.push(result)
  }
  return { lines }
}

/** Share one menu snapshot. Placement rejects the first invalid line, while reorder reports each omission. */
export async function prepareLinePricing(
  businessId: number,
  requested: OrderRequestLine[],
  available: (id: number, categoryId: number) => boolean,
) {
  // Read the menu once for the basket. Bound each option query by the maximum
  // for a single dish so large baskets stay below SQLite's parameter limit.
  const productIds = [...new Set(requested.map(line => Number(line.productId)).filter(id => Number.isSafeInteger(id) && id > 0))]
  const optionIds = [...new Set(requested.flatMap(line => (line.modifierIds ?? []).map(Number)).filter(id => Number.isSafeInteger(id) && id > 0))]
  const batches: number[][] = []
  for (let offset = 0; offset < optionIds.length; offset += MAX_LINE_OPTIONS)
    batches.push(optionIds.slice(offset, offset + MAX_LINE_OPTIONS))
  const [productRows, groupRows, optionBatches] = await Promise.all([
    productIds.length ? db.selectFrom('products').where('id', 'in', productIds).selectAll().execute() : Promise.resolve([]),
    productIds.length
      ? db.selectFrom('modifier_groups').where('product_id', 'in', productIds).where('deleted_at', 'is', null).orderBy('id').selectAll().execute()
      : Promise.resolve([]),
    Promise.all(batches.map(ids => db.selectFrom('modifiers')
      .where('id', 'in', ids)
      .where('deleted_at', 'is', null)
      .where('is_available', '=', 1)
      .selectAll()
      .execute())),
  ])
  const productsById = new Map((productRows as Array<Record<string, unknown>>).map(product => [Number(product.id), product]))
  const groupsByProduct = new Map<number, typeof groupRows>()
  for (const group of groupRows)
    groupsByProduct.set(Number(group.product_id), [...(groupsByProduct.get(Number(group.product_id)) ?? []), group])
  const byOptionId = new Map(optionBatches.flat().map(option => [option.id, option]))

  return (line: OrderRequestLine): PricedLine | Pick<RejectedOrder, 'reason' | 'code'> => {
    const quantity = lineQuantity(line.quantity)
    if (quantity === null)
      return { reason: t('checkout.line_quantity', { max: MAX_LINE_QUANTITY }), code: 'line_quantity' }

    const product = productsById.get(Number(line.productId))

    if (!product)
      return { reason: t('order_errors.item_gone'), code: 'menu_item_unavailable' }

    // A product belonging to another business would otherwise let someone
    // order a farm box at a coffee shop's prices.
    if (Number(product.business_id) !== businessId)
      return { reason: t('order_errors.item_other_business'), code: 'menu_item_unavailable' }

    if (product.archived_at != null || Number(product.is_available) !== 1)
      return { reason: t('order_errors.item_unavailable', { name: String(product.name) }), code: 'menu_item_unavailable' }

    if (!available(Number(product.id), Number(product.category_id)))
      return { reason: t('menu_availability.checkout_issue', { name: String(product.name) }), code: 'menu_item_time_unavailable' }

    const groups = groupsByProduct.get(Number(product.id)) ?? []
    const byGroupId = new Map(groups.map(group => [group.id, group]))
    const quantityByOption = new Map<number, number>()
    for (const rawId of line.modifierIds ?? []) {
      const id = Number(rawId)
      if (!Number.isSafeInteger(id) || id < 1)
        return { reason: t('order_errors.option_unavailable'), code: 'option_invalid' }
      quantityByOption.set(id, (quantityByOption.get(id) ?? 0) + 1)
    }

    const quantitiesByGroup = new Map<number, number>()
    const modifiers: PricedLine['modifiers'] = []
    for (const [id, count] of quantityByOption) {
      const modifier = byOptionId.get(id)
      if (!modifier)
        return { reason: t('order_errors.option_unavailable'), code: 'option_invalid' }

      const group = byGroupId.get(modifier.modifier_group_id)
      if (!group)
        return { reason: t('order_errors.option_foreign'), code: 'option_invalid' }
      if (count > 1 && Number(group.allows_quantity) !== 1)
        return { reason: t('order_errors.option_once', { group: group.name }), code: 'option_invalid' }

      quantitiesByGroup.set(group.id, (quantitiesByGroup.get(group.id) ?? 0) + count)
      modifiers.push({
        modifierId: modifier.id,
        groupName: group.name,
        name: modifier.name,
        priceDeltaCents: modifier.price_delta_cents,
        quantity: count,
      })
    }

    for (const group of groups) {
      const chosen = quantitiesByGroup.get(group.id) ?? 0

      if (chosen < group.min_selections)
        return { reason: t('order_errors.choice_required', { name: String(product.name), group: group.name }), code: 'option_invalid' }

      if (chosen > group.max_selections)
        return { reason: t('order_errors.too_many_choices', { group: group.name }), code: 'option_invalid' }
    }

    const unitPriceCents = Number(product.price ?? 0)
    if (unitPriceCents + modifiers.reduce((sum, option) => sum + option.priceDeltaCents * option.quantity, 0) < 1)
      return { reason: t('order_errors.option_price'), code: 'option_invalid' }

    return {
      productId: Number(product.id),
      name: String(product.name),
      unitPriceCents,
      quantity,
      modifiers,
    }
  }
}

/**
 * The order's lines, with each modifier's name and price copied onto them.
 *
 * Copied rather than referenced because the menu changes: guacamole goes up, an
 * option is renamed, a group is deleted, and none of that may retroactively
 * rewrite what somebody was charged.
 */
export async function writeLines(orderId: number, priced: PricedLine[], requested: OrderRequestLine[]): Promise<void> {
  if (!priced.length)
    return

  // No uuid: the framework's OrderItem carries only `useTimestamps`, so the
  // column does not exist on this table.
  const inserted = await db.insertInto('order_items').values(priced.map((line, index) => ({
    order_id: orderId,
    product_id: line.productId,
    product_name: line.name,
    quantity: line.quantity,
    price: line.unitPriceCents + line.modifiers.reduce((sum, modifier) => sum + modifier.priceDeltaCents * modifier.quantity, 0),
    special_instructions: requested[index]?.notes ?? '',
  })) as never).returning('id').execute() as Array<{ id: number }>

  // One statement inserts the rows in the order given, so their ids ascend in
  // that order. RETURNING itself promises no order, so sort before pairing.
  const itemIds = inserted.map(row => Number(row.id)).sort((left, right) => left - right)
  if (itemIds.length !== priced.length)
    throw new Error(`Expected ${priced.length} order lines for order ${orderId}, wrote ${itemIds.length}.`)

  const modifiers = priced.flatMap((line, index) => line.modifiers.map(modifier => ({
    uuid: crypto.randomUUID(),
    order_item_id: itemIds[index]!,
    modifier_id: modifier.modifierId,
    group_name: modifier.groupName,
    name: modifier.name,
    price_delta_cents: modifier.priceDeltaCents,
    quantity: modifier.quantity,
  })))
  if (modifiers.length)
    await db.insertInto('order_item_modifiers').values(modifiers as never).execute()
}

/** Unassigned marketplace fees and tips use party ID zero until acceptance. */
async function writeLedger(
  orderId: number,
  businessId: number,
  pricing: ReturnType<typeof priceOrder>,
  currency: string,
  walletCents: number,
): Promise<void> {
  for (const row of orderLedgerShares(pricing)) {
    if (row.cents === 0)
      continue

    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: row.partyType,
      party_id: row.partyType === 'business' ? businessId : 0,
      kind: row.kind,
      amount_cents: row.cents,
      currency,
      ...ledgerDescription(row.key),
      external_reference: '',
    } as never).executeTakeFirst()
  }
  if (walletCents > 0) {
    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: 'platform',
      party_id: 0,
      kind: 'adjustment',
      amount_cents: -walletCents,
      currency,
      ...ledgerDescription('checkout_wallet_funding'),
      external_reference: `checkout-wallet:${orderId}`,
    }).execute()
  }
}

/** Prep time plus a rough ride, so the first estimate is not a lie by omission. */
function readyInMinutes(
  business: Record<string, unknown>,
  pricing: ReturnType<typeof priceOrder>,
  fulfilment?: PlaceOrderInput['fulfilment'],
  deliverySpeed?: PlaceOrderInput['deliverySpeed'],
): number {
  const isDelivery = fulfilment === 'delivery' || pricing.deliveryFeeCents > 0 || pricing.deliveryFeeSavedCents > 0 || pricing.priorityFeeSavedCents > 0
  const isPriority = isDelivery && (deliverySpeed === 'priority' || pricing.priorityFeeCents > 0 || pricing.priorityFeeSavedCents > 0)
  return firstEstimateMinutes(kitchenPrepMinutes(business), isDelivery ? 'delivery' : 'pickup', isPriority ? 'priority' : 'standard')
}
