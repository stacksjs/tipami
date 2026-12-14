import type { GroupViewer } from './group'
import type { VerifiedGroupPaymentIntent } from '../Payment/group-card'
import type { PlaceOrderInput, priceGroupSplit } from './place'
import { db } from '@stacksjs/database'
import { customerIdsForBuyer } from '../Visitor/identity'
import { retrieveStripePaymentIntent } from '../Payment/group-card'
import { normalizePlacementKey, placementAttempt, placementFingerprint } from './placement-attempt'

type Quote = Extract<Awaited<ReturnType<typeof priceGroupSplit>>, { ok: true }>
type PaidShare = {
  uuid: string
  member_key: string
  amount_cents: number
  currency: string
  status: string
  paid_at: string
  stripe_payment_intent_id: string
}

async function sharesFor(groupId: number) {
  return await db.selectFrom('group_order_shares')
    .where('group_order_id', '=', groupId).orderBy('id', 'asc')
    .select(['uuid', 'member_key', 'amount_cents', 'currency', 'status', 'paid_at', 'stripe_payment_intent_id'])
    .execute() as unknown as PaidShare[]
}

export interface GroupSettlement {
  groupId: number
  checkout: Quote['checkout']
  items: Quote['items']
  shares: PaidShare[]
}

/** Read Stripe outside the order write transaction. A retry after commit only
 * reads the host's saved placement, even if a card was since refunded. */
export async function paidGroupSettlement(
  code: string,
  host: GroupViewer,
  verify: (id: string) => Promise<VerifiedGroupPaymentIntent | null> = retrieveStripePaymentIntent,
) {
  const group = await db.selectFrom('group_orders')
    .join('group_checkouts', 'group_checkouts.group_order_id', '=', 'group_orders.id')
    .where('group_orders.code', '=', code).where('group_orders.payment_mode', '=', 'split')
    .select(['group_orders.id', 'group_orders.uuid', 'group_orders.customer_id', 'group_orders.status', 'group_checkouts.checkout', 'group_checkouts.items'])
    .executeTakeFirst()
  const key = normalizePlacementKey(group?.uuid)
  if (!group || !key || !(await customerIdsForBuyer(host.visitorToken, host.userId)).includes(Number(group.customer_id)))
    return null
  const groupId = Number(group.id)
  const checkout = JSON.parse(String(group.checkout)) as Quote['checkout']
  const input: PlaceOrderInput = {
    ...checkout, userId: host.userId, visitorToken: host.visitorToken, lines: [], groupCode: code, placementKey: key, expectedTotalCents: checkout.pricing.totalCents,
  }
  const previous = await placementAttempt(key, input, placementFingerprint(input))
  if (previous)
    return previous === 'conflict' ? null : { previous }
  if (group.status !== 'locked')
    return null
  const shares = await sharesFor(groupId)
  if (!shares.length || shares.some(s => s.status !== 'paid' || !Number.isFinite(Date.parse(s.paid_at))
    || !/^c[1-9]\d*$/.test(s.member_key) || !/^pi_[a-zA-Z0-9_]+$/.test(s.stripe_payment_intent_id)
    || s.currency !== checkout.currency || !Number.isSafeInteger(s.amount_cents) || s.amount_cents <= 0)
    || new Set(shares.map(s => s.stripe_payment_intent_id)).size !== shares.length
    || shares.reduce((sum, s) => sum + s.amount_cents, 0) !== checkout.pricing.totalCents)
    return null

  for (const share of shares) {
    const intent = await verify(share.stripe_payment_intent_id)
    if (!intent || intent.livemode !== false || intent.id !== share.stripe_payment_intent_id
      || intent.status !== 'succeeded' || intent.currency !== checkout.currency || intent.amount !== share.amount_cents
      || intent.amountReceived !== intent.amount || intent.metadata?.groupOrderId !== String(groupId)
      || intent.metadata.groupShareUuid !== share.uuid)
      return null
  }
  const items = JSON.parse(String(group.items)) as Quote['items']
  return { input, settlement: { groupId, checkout, items, shares } }
}

/** Run with the order's write lock, after repricing and before redeeming any offer. */
export async function settlementMatches(settlement: GroupSettlement, quote: Quote) {
  const { groupId, shares, items, checkout } = settlement
  if (JSON.stringify(quote.checkout) !== JSON.stringify(checkout) || JSON.stringify(quote.items) !== JSON.stringify(items)
    || shares.length !== quote.groupMembers.size || shares.some(s => !quote.groupMembers.has(s.member_key))
    || JSON.stringify(await sharesFor(groupId)) !== JSON.stringify(shares))
    return false
  const used = await db.selectFrom('payments')
    .where('transaction_id', 'in', shares.map(s => s.stripe_payment_intent_id)).select(['id']).executeTakeFirst()
  return !used
}

export async function recordGroupPayments(orderId: number, settlement: GroupSettlement) {
  for (const share of settlement.shares) {
    await db.insertInto('payments').values({
      uuid: crypto.randomUUID(), order_id: orderId, customer_id: Number(share.member_key.slice(1)),
      amount: share.amount_cents, currency: share.currency, method: 'creditCard', status: 'succeeded',
      payment_provider: 'stripe', transaction_id: share.stripe_payment_intent_id,
      provider_captured_at: Date.parse(share.paid_at), reference_number: share.uuid,
      notes: 'Stripe test mode. No money moved.',
    } as never).execute()
  }
}
