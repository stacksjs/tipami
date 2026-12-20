import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { foodFullyCompensated } from '../Order/issue-allocation'

export interface StampResult {
  awarded: boolean
  stamps: number
  targetStamps: number
  readyToRedeem: boolean
}

/**
 * Support statuses in which a report's approved amount has gone back to the
 * buyer, as card money or as Tipami credit.
 */
const COMPENSATED_ISSUE_STATUSES = ['credit_issued', 'refunded', 'auto_approved', 'refund_reimbursed']

/**
 * Give the buyer a punch-card stamp for a delivered order.
 *
 * A stamp belongs to the order that earned it (`loyalty_stamps.order_id` is
 * unique), so a second delivery event for the same order, a retried courier
 * request or a replayed listener, adds nothing. An order that already stands
 * fully refunded earns none.
 */
export async function recordLoyaltyStamp(orderId: number): Promise<StampResult> {
  const none = (targetStamps = 0): StampResult => ({ awarded: false, stamps: 0, targetStamps, readyToRedeem: false })
  const config = await getMarketplaceConfig()
  if (!config.features.loyalty)
    return none()

  const order = await db.selectFrom('orders').where('id', '=', orderId)
    .select(['business_id', 'customer_id', 'subtotal_cents', 'status']).executeTakeFirst()
  if (!order || order.status !== 'DELIVERED' || order.customer_id == null || order.business_id == null)
    return none()
  const businessId = Number(order.business_id)
  const customerId = Number(order.customer_id)

  const biz = await db.selectFrom('businesses')
    .where('id', '=', businessId)
    .select(['loyalty_target_stamps', 'loyalty_reward_cents', 'loyalty_reward_percent', 'loyalty_min_order_cents', 'features_json'] as never)
    .executeTakeFirst() as { loyalty_target_stamps?: number, loyalty_reward_cents?: number, loyalty_reward_percent?: number, loyalty_min_order_cents?: number, features_json?: string } | undefined
  if (!parseBusinessFeatures(biz?.features_json).loyaltyEnabled)
    return none()

  const target = Number(biz?.loyalty_target_stamps ?? 0)
  const reward = Number(biz?.loyalty_reward_cents ?? 0)
  const rewardPercent = Number(biz?.loyalty_reward_percent ?? 0)
  const minOrder = Number(biz?.loyalty_min_order_cents ?? 0)
  if (target <= 0 || (reward <= 0 && rewardPercent <= 0) || Number(order.subtotal_cents ?? 0) < minOrder)
    return none(target)

  return await db.transaction(async () => {
    const existing = await db.selectFrom('loyalty_stamps').where('order_id', '=', orderId).select('id').executeTakeFirst()
    if (existing || await fullyRefunded(orderId))
      return none(target)

    const now = new Date().toISOString()
    let card = await db.selectFrom('loyalty_cards')
      .where('business_id', '=', businessId)
      .where('customer_id', '=', customerId)
      .select(['id', 'stamps'])
      .executeTakeFirst() as { id: number, stamps: number } | undefined
    if (!card) {
      const created = await db.insertInto('loyalty_cards').values({
        uuid: crypto.randomUUID(),
        business_id: businessId,
        customer_id: customerId,
        stamps: 0,
        lifetime_redemptions: 0,
      } as never).returning('id').executeTakeFirstOrThrow() as { id: number }
      card = { id: Number(created.id), stamps: 0 }
    }

    const stamps = Number(card.stamps ?? 0) + 1
    await db.updateTable('loyalty_cards').set({ stamps, updated_at: now } as never).where('id', '=', Number(card.id)).execute()
    await db.insertInto('loyalty_stamps').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      loyalty_card_id: Number(card.id),
      business_id: businessId,
      customer_id: customerId,
    } as never).execute()

    return { awarded: true, stamps, targetStamps: target, readyToRedeem: stamps >= target }
  }, sqliteWriteOptions())
}

/**
 * Keep an order's stamp in step with its refunds: take it off the card once
 * the buyer has been paid back for the whole order, and give it back if that
 * stops being true (a refund that failed after it was recorded).
 *
 * Writes without opening a transaction of its own: call it inside the write
 * transaction that changed the refund, so the two commit together.
 */
export async function reconcileLoyaltyStampRefund(orderId: number): Promise<void> {
  const stamp = await db.selectFrom('loyalty_stamps').where('order_id', '=', orderId)
    .select(['id', 'loyalty_card_id', 'revoked_at', 'reclaimed']).executeTakeFirst() as
    { id: number, loyalty_card_id: number, revoked_at: string | null, reclaimed: number } | undefined
  if (!stamp)
    return

  const refunded = await fullyRefunded(orderId)
  const now = new Date().toISOString()
  if (refunded && stamp.revoked_at == null) {
    const card = await db.selectFrom('loyalty_cards').where('id', '=', stamp.loyalty_card_id).select('stamps').executeTakeFirst()
    const reclaimed = Number(card?.stamps ?? 0) > 0
    if (reclaimed)
      await db.updateTable('loyalty_cards').set({ stamps: Number(card!.stamps) - 1, updated_at: now } as never).where('id', '=', stamp.loyalty_card_id).execute()
    await db.updateTable('loyalty_stamps').set({ revoked_at: now, reclaimed: reclaimed ? 1 : 0, updated_at: now } as never)
      .where('id', '=', stamp.id).execute()
  }
  else if (!refunded && stamp.revoked_at != null) {
    if (Number(stamp.reclaimed) === 1) {
      const card = await db.selectFrom('loyalty_cards').where('id', '=', stamp.loyalty_card_id).select('stamps').executeTakeFirst()
      await db.updateTable('loyalty_cards').set({ stamps: Number(card?.stamps ?? 0) + 1, updated_at: now } as never).where('id', '=', stamp.loyalty_card_id).execute()
    }
    await db.updateTable('loyalty_stamps').set({ revoked_at: null, reclaimed: 0, updated_at: now } as never)
      .where('id', '=', stamp.id).execute()
  }
}

/** Re-check the stamps of every round on a dine-in tab, after one of its shares was refunded. */
export async function reconcileTabLoyaltyStamps(tabId: number): Promise<void> {
  const rounds = await db.selectFrom('orders').where('tab_id', '=', tabId).select('id').execute()
  for (const round of rounds)
    await reconcileLoyaltyStampRefund(Number(round.id))
}

/**
 * Whether the buyer has been paid back for the whole order: support reports
 * that refunded or credited every cent of the food, or, for a dine-in round,
 * every paid share of its tab refunded.
 */
async function fullyRefunded(orderId: number): Promise<boolean> {
  const order = await db.selectFrom('orders').where('id', '=', orderId)
    .select(['subtotal_cents', 'discount_amount', 'tax_amount', 'delivery_fee', 'service_fee_cents', 'tip_amount', 'store_tip_cents', 'total_amount', 'tab_id'])
    .executeTakeFirst() as Record<string, number | null> | undefined
  if (!order)
    return false

  if (order.tab_id != null) {
    const [tab] = await db.unsafe(`
      SELECT COUNT(*) AS paid, SUM(CASE WHEN refunds.state = 'refunded' THEN 1 ELSE 0 END) AS refunded
      FROM dine_tab_shares AS shares
      LEFT JOIN dine_share_refunds AS refunds ON refunds.dine_tab_share_id = shares.id
      WHERE shares.tab_id = ? AND shares.paid_at IS NOT NULL
    `, [Number(order.tab_id)]).execute() as Array<{ paid: number, refunded: number | null }>
    if (Number(tab?.paid ?? 0) > 0 && Number(tab?.refunded ?? 0) === Number(tab?.paid))
      return true
  }

  const issues = await db.selectFrom('order_issues').where('order_id', '=', orderId)
    .where('status', 'in', COMPENSATED_ISSUE_STATUSES)
    .select(['approved_cents', 'tax_refund_cents', 'fee_refund_cents']).execute()
  if (!issues.length)
    return false
  return foodFullyCompensated({
    subtotalCents: Number(order.subtotal_cents ?? 0),
    discountCents: Number(order.discount_amount ?? 0),
    taxCents: Number(order.tax_amount ?? 0),
    deliveryFeeCents: Number(order.delivery_fee ?? 0),
    serviceFeeCents: Number(order.service_fee_cents ?? 0),
    tipCents: Number(order.tip_amount ?? 0),
    storeTipCents: Number(order.store_tip_cents ?? 0),
    totalCents: Number(order.total_amount ?? 0),
  }, issues.map(issue => ({
    approved_cents: Number(issue.approved_cents ?? 0),
    tax_refund_cents: Number(issue.tax_refund_cents ?? 0),
    fee_refund_cents: Number(issue.fee_refund_cents ?? 0),
  })))
}
