import { db, sqliteWriteOptions } from '@stacksjs/database'
import { MIN_STRIPE_CHARGE_CENTS, sandboxKeys } from '../Payment/sandbox'
import { readOrderInput } from './api'
import { groupPaymentOpen } from './group'
import { priceGroupSplit } from './place'
import { customerIdsForBuyer } from '../Visitor/identity'

export interface VerifiedGroupPaymentIntent {
  id: string
  status: string
  livemode: boolean
  amount: number
  amountReceived: number
  currency: string
  metadata?: Record<string, string>
}

async function retrieveStripePaymentIntent(id: string): Promise<VerifiedGroupPaymentIntent | null> {
  if ('reason' in sandboxKeys())
    return null
  try {
    const { stripe } = await import('@stacksjs/payments')
    const intent = await stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] })
    const charge = intent.latest_charge
    if (!charge || typeof charge === 'string' || charge.livemode !== false || charge.disputed
      || charge.amount_refunded !== 0 || charge.amount_captured !== intent.amount)
      return null
    return {
      id: intent.id,
      status: intent.status,
      livemode: intent.livemode,
      amount: intent.amount,
      amountReceived: intent.amount_received,
      currency: intent.currency,
      metadata: intent.metadata ?? {},
    }
  }
  catch {
    return null
  }
}

/**
 * Split-pay group delivery (fusing Tipami's group order builder with
 * cent-conserving proportional bill splitting).
 *
 * Unlike single-payer group carts where one colleague has to front $180 for
 * the office lunch, Tipami computes each member's exact share of food,
 * delivery fee, service fee, tax, and tip using largest-remainder rounding
 * so the sum of shares ALWAYS equals the exact order total to the cent.
 */

export interface GroupShareView {
  id: number
  uuid: string
  memberName: string
  subtotalCents: number
  feeShareCents: number
  taxShareCents: number
  tipShareCents: number
  amountCents: number
  currency: string
  status: 'pending' | 'paid'
  paidAt: string | null
}

export interface GroupSplitSummary {
  code: string
  paymentMode: 'host' | 'split'
  currency: string
  totalCents: number
  paidCents: number
  remainingCents: number
  allPaid: boolean
  shares: GroupShareView[]
}

/**
 * Largest-remainder proportional cent allocation. Guarantees that the returned
 * integer array sums to `totalCents` exactly with zero drift.
 */
function allocateProportionally(weights: number[], totalCents: number): number[] {
  const n = weights.length
  if (n === 0 || totalCents <= 0)
    return Array.from({ length: n }, () => 0)

  const sumWeights = weights.reduce((a, b) => a + Math.max(0, b), 0)
  const effectiveWeights = sumWeights > 0 ? weights.map(w => Math.max(0, w)) : Array.from({ length: n }, () => 1)
  const denom = effectiveWeights.reduce((a, b) => a + b, 0)

  const exact = effectiveWeights.map(w => (w * totalCents) / denom)
  const floors = exact.map(v => Math.floor(v))
  const remainder = totalCents - floors.reduce((a, b) => a + b, 0)

  const order = exact
    .map((v, i) => ({ i, frac: v - floors[i]! }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)

  for (let k = 0; k < remainder; k++) {
    const idx = order[k % n]!.i
    floors[idx] = (floors[idx] ?? 0) + 1
  }
  return floors
}

function shapeShare(row: Record<string, unknown>): GroupShareView {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    memberName: String(row.member_name),
    subtotalCents: Number(row.subtotal_cents ?? 0),
    feeShareCents: Number(row.fee_share_cents ?? 0),
    taxShareCents: Number(row.tax_share_cents ?? 0),
    tipShareCents: Number(row.tip_share_cents ?? 0),
    amountCents: Number(row.amount_cents ?? 0),
    currency: String(row.currency ?? 'usd'),
    status: row.status === 'paid' ? 'paid' : 'pending',
    paidAt: row.paid_at ? String(row.paid_at) : null,
  }
}

type SplitResult = { ok: true, summary: GroupSplitSummary } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }

export async function enableGroupSplitPay(
  code: string,
  host: { visitorToken: unknown, userId: number | null },
  choices: Record<string, unknown> = {},
): Promise<SplitResult> {
  return db.transaction(async (): Promise<SplitResult> => {
    const group = await db.selectFrom('group_orders')
      .join('businesses', 'businesses.id', '=', 'group_orders.business_id')
      .where('group_orders.code', '=', code)
      .select(['group_orders.id', 'group_orders.customer_id', 'group_orders.payment_mode', 'businesses.slug'])
      .executeTakeFirst() as { id: number, customer_id: number, payment_mode: string, slug: string } | undefined
    if (!group)
      return { ok: false, status: 404, reason: 'Group order not found.' }
    const hostIds = await customerIdsForBuyer(host.visitorToken, host.userId)
    if (!hostIds.includes(Number(group.customer_id)))
      return { ok: false, status: 403, reason: 'Only the host can enable split pay for this group.' }
    if (group.payment_mode === 'split')
      return { ok: false, status: 409, reason: 'Reopen the group before splitting it again.' }
    if (['deliveryFeeCents', 'serviceFeeCents', 'taxCents'].some(key => choices[key] !== undefined))
      return { ok: false, status: 422, reason: 'Fees and tax are calculated at checkout.' }

    const input = readOrderInput({ ...choices, businessSlug: group.slug, groupCode: code, lines: [], visitorToken: host.visitorToken })
    if ('reason' in input)
      return { ok: false, status: 422, reason: input.reason }
    if (input.walletCreditCents || input.paymentPreference === 'wallet')
      return { ok: false, status: 422, reason: 'Wallet credit cannot be split across diners.' }

    const quote = await priceGroupSplit({ ...input, userId: host.userId })
    if (!quote.ok)
      return { ok: false, status: quote.code === 'group_unavailable' ? 409 : 422, reason: quote.reason }

    const { pricing, groupMembers, currency, inclusiveTax } = quote
    if (choices.expectedTotalCents !== undefined && choices.expectedTotalCents !== pricing.totalCents)
      return { ok: false, status: 409, reason: 'The total changed. Review the order before splitting it.' }

    // Dish offers belong to the diner who chose the dish. Allocate the remaining
    // order-wide discount, fees and tips without charging inclusive VAT twice.
    const members = [...groupMembers.entries()]
    const weights = members.map(([, member]) => member.subtotalCents)
    const food = allocateProportionally(weights, pricing.subtotalCents - pricing.discountCents)
    const fees = allocateProportionally(food, pricing.deliveryFeeCents + pricing.serviceFeeCents)
    const tax = allocateProportionally(food, inclusiveTax ? 0 : pricing.taxCents)
    const tips = allocateProportionally(food, pricing.tipCents + pricing.storeTipCents)
    const amounts = food.map((subtotal, i) => subtotal + fees[i]! + tax[i]! + tips[i]!)
    if (amounts.reduce((sum, amount) => sum + amount, 0) !== pricing.totalCents)
      return { ok: false, status: 409, reason: 'The shares do not match the checkout total.' }
    if (amounts.some(amount => amount < MIN_STRIPE_CHARGE_CENTS))
      return { ok: false, status: 422, reason: 'A share is below the card minimum. Pay together instead.' }

    await db.updateTable('group_orders')
      .set({ status: 'locked', payment_mode: 'split', updated_at: new Date().toISOString() } as never)
      .where('id', '=', Number(group.id))
      .execute()

    for (const [i, [memberKey, member]] of members.entries()) {
      await db.insertInto('group_order_shares').values({
        uuid: crypto.randomUUID(),
        group_order_id: Number(group.id),
        member_key: memberKey,
        member_name: member.name,
        subtotal_cents: food[i]!,
        fee_share_cents: fees[i]!,
        tax_share_cents: tax[i]!,
        tip_share_cents: tips[i]!,
        amount_cents: amounts[i]!,
        currency,
        status: 'pending',
      } as never).executeTakeFirst()
    }
    return { ok: true, summary: (await groupSplitSummary(code))! }
  }, sqliteWriteOptions())
}

export async function groupSplitSummary(code: string): Promise<GroupSplitSummary | null> {
  const group = await db.selectFrom('group_orders')
    .where('code', '=', code)
    .select(['id', 'code', 'payment_mode'])
    .executeTakeFirst() as { id: number, code: string, payment_mode?: string } | undefined
  if (!group)
    return null

  const rows = await db.selectFrom('group_order_shares')
    .where('group_order_id', '=', Number(group.id))
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as unknown as Array<Record<string, unknown>>

  const shares = rows.map(shapeShare)
  const totalCents = shares.reduce((s, r) => s + r.amountCents, 0)
  const paidCents = shares.filter(r => r.status === 'paid').reduce((s, r) => s + r.amountCents, 0)
  const currency = shares[0]?.currency ?? 'usd'

  return {
    code: String(group.code),
    paymentMode: group.payment_mode === 'split' ? 'split' : 'host',
    currency,
    totalCents,
    paidCents,
    remainingCents: Math.max(0, totalCents - paidCents),
    allPaid: shares.length > 0 && paidCents >= totalCents,
    shares,
  }
}

export async function markGroupSharePaid(
  code: string,
  shareUuid: string,
  paymentIntentId: string | undefined,
  actor: { visitorToken: unknown, userId: number | null },
  verifyPaymentIntent?: (intentId: string) => Promise<VerifiedGroupPaymentIntent | null>,
): Promise<SplitResult> {
  const group = await db.selectFrom('group_orders')
    .where('code', '=', code)
    .select(['id', 'customer_id'])
    .executeTakeFirst() as { id: number, customer_id: number } | undefined
  if (!group)
    return { ok: false, status: 404, reason: 'Group order not found.' }

  const cleanIntent = paymentIntentId ? String(paymentIntentId).trim() : ''
  const sharePreview = await db.selectFrom('group_order_shares')
    .where('uuid', '=', shareUuid)
    .where('group_order_id', '=', Number(group.id))
    .select(['id', 'member_key', 'amount_cents', 'currency', 'status'])
    .executeTakeFirst() as { id: number, member_key?: string, amount_cents: number, currency: string, status: string } | undefined
  if (!sharePreview)
    return { ok: false, status: 404, reason: 'Group share not found.' }

  const actorIds = await customerIdsForBuyer(actor.visitorToken, actor.userId)
  const isHost = actorIds.includes(Number(group.customer_id))
  const isShareMember = actorIds.some(id => `c${id}` === sharePreview.member_key)
  if (!isHost && !isShareMember)
    return { ok: false, status: 403, reason: 'Only the host or share participant can settle this share.' }

  if (!/^pi_[a-zA-Z0-9_]+$/.test(cleanIntent))
    return { ok: false, status: 422, reason: 'A verified Stripe PaymentIntent is required to mark this share paid.' }

  const verified = await (verifyPaymentIntent ?? retrieveStripePaymentIntent)(cleanIntent)
  if (!verified || verified.id !== cleanIntent || verified.livemode !== false || verified.status !== 'succeeded')
    return { ok: false, status: 422, reason: 'The Stripe sandbox payment has not succeeded.' }
  if (verified.amount !== Number(sharePreview.amount_cents) || verified.amountReceived !== verified.amount
    || verified.currency.toLowerCase() !== sharePreview.currency.toLowerCase())
    return { ok: false, status: 422, reason: 'The Stripe payment amount or currency does not match this share.' }
  if (verified.metadata?.groupShareUuid !== shareUuid || verified.metadata.groupOrderId !== String(group.id))
    return { ok: false, status: 422, reason: 'The Stripe payment does not belong to this group share.' }

  return db.transaction(async (): Promise<SplitResult> => {
    // The host may have reopened the basket while Stripe was answering.
    if (!await groupPaymentOpen(code))
      return { ok: false, status: 409, reason: 'This split is no longer active.' }
    const share = await db.selectFrom('group_order_shares')
      .where('uuid', '=', shareUuid)
      .where('group_order_id', '=', Number(group.id))
      .select(['id', 'status'])
      .executeTakeFirst() as { id: number, status: string } | undefined
    if (!share)
      return { ok: false, status: 404, reason: 'Group share not found.' }
    if (share.status === 'paid')
      return { ok: false, status: 409, reason: 'This share has already been paid.' }

    const reused = await db.selectFrom('group_order_shares')
      .where('stripe_payment_intent_id', '=', cleanIntent)
      .select(['id'])
      .executeTakeFirst()
    if (reused)
      return { ok: false, status: 409, reason: 'That payment has already been applied to another group share.' }

    const now = new Date().toISOString()
    await db.updateTable('group_order_shares')
      .set({
        status: 'paid',
        stripe_payment_intent_id: cleanIntent,
        paid_at: now,
        updated_at: now,
      } as never)
      .where('id', '=', Number(share.id))
      .where('status', '=', 'pending')
      .execute()

    return { ok: true, summary: (await groupSplitSummary(code))! }
  }, sqliteWriteOptions())
}
