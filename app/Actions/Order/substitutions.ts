import type { Subject } from './adjustment-subject'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { t, translateFor } from '../Locale/translate'
import { notifyBuyerOrderMilestone } from '../Notify/dispatch'
import { customerIdsForBuyer } from '../Visitor/identity'
import { apply } from './adjustment-apply'
import { priceWithLineAt } from './adjustment-pricing'
import { subjectById } from './adjustment-subject'
import { allocateLineCredit, issueAmounts } from './issue-allocation'
import { orderPaymentSettled } from './settled-payment'
import { creditedLines, substitutionCredits } from './substitution-credit'
import { publishTrackingChange } from './tracking-stream'

/**
 * A dish the kitchen has run out of.
 *
 * Instead of cancelling a whole order, the kitchen offers another dish or asks
 * to leave the line out, and the buyer agrees or not from the tracking page.
 *
 * What agreeing does to the money depends on whether it has been paid:
 *
 * - A paid order keeps its amounts, and its lines keep the price they were sold
 *   at. The difference, as the buyer really paid it (after any discount, with
 *   tax), becomes Tipami credit, charged to the restaurant.
 *   `substitution-credit.ts` tells everything that pays money back about it.
 * - An unpaid order is priced again with the new line, so the bill is right.
 */

export interface OrderSubstitutionRecord {
  id: number
  uuid: string
  orderId: number
  orderItemId: number
  originalName: string
  quantity: number
  replacementProductId: number | null
  replacementName: string
  /** What the replacement contains, as its menu entry declares it. */
  replacementAllergens: string[]
  deltaCents: number
  /** What the buyer got back as credit. 0 on an order that was not paid yet. */
  creditCents: number
  status: 'proposed' | 'accepted' | 'removed' | 'declined' | 'withdrawn'
  note: string
  createdAt: string | null
}

type Refused<S extends number> = { ok: false, status: S, reason: string }

function allergenList(value: unknown): string[] {
  try {
    const list = JSON.parse(String(value ?? '[]'))
    return Array.isArray(list) ? list.map(String) : []
  }
  catch {
    return []
  }
}

function shape(row: Record<string, unknown>): OrderSubstitutionRecord {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    orderId: Number(row.order_id),
    orderItemId: Number(row.order_item_id),
    originalName: String(row.original_name ?? ''),
    quantity: Number(row.quantity ?? 1),
    replacementProductId: row.replacement_product_id == null ? null : Number(row.replacement_product_id),
    replacementName: String(row.replacement_name ?? ''),
    replacementAllergens: allergenList(row.replacement_allergens),
    deltaCents: Number(row.delta_cents ?? 0),
    creditCents: Number(row.credit_cents ?? 0),
    status: String(row.status ?? 'proposed') as OrderSubstitutionRecord['status'],
    note: String(row.note ?? ''),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

/** Every substitution on these orders, newest first. */
export async function substitutionsForOrders(orderIds: number[]): Promise<OrderSubstitutionRecord[]> {
  if (!orderIds.length)
    return []
  const rows = await db.unsafe(`
    SELECT sub.*, item.quantity, product.allergens AS replacement_allergens
    FROM order_substitutions AS sub
    LEFT JOIN order_items AS item ON item.id = sub.order_item_id
    LEFT JOIN products AS product ON product.id = sub.replacement_product_id
    WHERE sub.order_id IN (${orderIds.map(() => '?').join(',')})
    ORDER BY sub.id DESC
  `, orderIds).execute() as Array<Record<string, unknown>>
  return rows.map(shape)
}

export async function orderSubstitutionsFor(orderId: number): Promise<OrderSubstitutionRecord[]> {
  return await substitutionsForOrders([orderId])
}

interface Line { id: number, product_id: number | null, product_name: string | null, price: number, quantity: number }

async function orderLines(orderId: number): Promise<Line[]> {
  const lines = await db.selectFrom('order_items').where('order_id', '=', orderId).orderBy('id')
    .select(['id', 'product_id', 'product_name', 'price', 'quantity']).execute() as Line[]
  // Orders from before the name was kept on the line still have it on the menu.
  const unnamed = lines.filter(line => !line.product_name && line.product_id != null).map(line => Number(line.product_id))
  if (unnamed.length === 0)
    return lines
  const products = await db.selectFrom('products').where('id', 'in', unnamed).select(['id', 'name']).execute() as Array<{ id: number, name: string }>
  const names = new Map(products.map(product => [Number(product.id), product.name]))
  return lines.map(line => line.product_name ? line : { ...line, product_name: names.get(Number(line.product_id)) ?? 'Item' })
}

/**
 * How the money of a change to this line would move, or null when it cannot:
 * a payment is in flight, the table's bill is being paid, or the order's own
 * amounts no longer add up.
 */
async function settlement(subject: Subject, lines: Line[], line: Line, deltaCents: number) {
  const orderId = Number(subject.order.id)
  const nothing = { creditCents: 0, taxCents: 0 }
  if (await orderPaymentSettled(orderId)) {
    const credits = await substitutionCredits(orderId)
    const issues = await db.selectFrom('order_issues').where('order_id', '=', orderId).where('status', '!=', 'rejected')
      .select(['approved_cents', 'requested_cents', 'tax_refund_cents', 'fee_refund_cents']).execute() as Array<Record<string, number>>
    const prior = [...credits.prior, ...issues.map(issue => ({
      approved_cents: Number(issue.approved_cents || issue.requested_cents),
      tax_refund_cents: Number(issue.tax_refund_cents),
      fee_refund_cents: Number(issue.fee_refund_cents),
    }))]
    if (deltaCents === 0)
      return { paid: true as const, ...nothing }
    const credit = allocateLineCredit(issueAmounts(subject.order), creditedLines(lines, credits), prior, Number(line.id), -deltaCents)
    return credit && { paid: true as const, ...credit }
  }

  if (subject.share || subject.payment.state !== 'none' || Number(subject.order.requires_checkout_payment) === 1)
    return null
  if (subject.order.tab_id != null) {
    const tab = await db.selectFrom('tabs').where('id', '=', Number(subject.order.tab_id)).select(['status']).executeTakeFirst()
    if (tab?.status !== 'open')
      return null
  }
  const priced = await priceWithLineAt(subject, Number(line.id), Number(line.price) + deltaCents / Number(line.quantity))
  return priced && { paid: false as const, priced }
}

async function kitchenOrder(businessSlug: string, orderId: number) {
  const business = await db.selectFrom('businesses').where('slug', '=', businessSlug)
    .select(['id', 'name']).executeTakeFirst() as { id: number, name: string } | undefined
  const subject = business && await subjectById(orderId)
  return business && subject && Number(subject.order.business_id) === Number(business.id) ? { business, subject } : null
}

const OPEN = ['PENDING', 'PROCESSING']

/** What the kitchen can offer instead of a line: dishes on sale now that cost no more. */
export async function substituteChoices(businessSlug: string, orderId: number, orderItemId: number): Promise<Array<{ id: number, name: string, priceCents: number }> | null> {
  const found = await kitchenOrder(businessSlug, orderId)
  const line = found && (await orderLines(orderId)).find(item => Number(item.id) === orderItemId)
  if (!found || !line)
    return null
  const rows = await db.selectFrom('products').where('business_id', '=', Number(found.business.id))
    .where('is_available', '=', 1).where('archived_at', 'is', null).where('price', '<=', Number(line.price)).where('price', '>', 0)
    .where('id', '!=', Number(line.product_id ?? 0))
    .select(['id', 'name', 'price']).orderBy('name', 'asc').execute() as Array<{ id: number, name: string, price: number }>
  return rows.map(row => ({ id: Number(row.id), name: String(row.name), priceCents: Number(row.price) }))
}

export async function proposeSubstitution(input: {
  businessSlug: string
  orderId: number
  orderItemId: number
  replacementProductId?: number | null
  note?: string
}): Promise<{ ok: true, substitution: OrderSubstitutionRecord } | Refused<404 | 409 | 422>> {
  const uuid = crypto.randomUUID()
  const created = await db.transaction(async () => {
    const refuse = <S extends 404 | 409 | 422>(status: S, key: string) => ({ ok: false as const, status, reason: t(`substitutions.${key}`) })
    const found = await kitchenOrder(input.businessSlug, input.orderId)
    if (!found)
      return refuse(404, 'order_missing')
    const { business, subject } = found
    const orderId = Number(subject.order.id)
    if (!OPEN.includes(String(subject.order.status)))
      return refuse(409, 'too_late_kitchen')

    const lines = await orderLines(orderId)
    const line = lines.find(item => Number(item.id) === input.orderItemId)
    if (!line)
      return refuse(404, 'order_missing')

    const earlier = await db.selectFrom('order_substitutions').where('order_id', '=', orderId)
      .where('status', 'in', ['proposed', 'accepted', 'removed']).select(['order_item_id', 'status', 'replacement_product_id']).execute() as Array<{ order_item_id: number, status: string, replacement_product_id: number | null }>
    if (earlier.some(row => Number(row.order_item_id) === Number(line.id)))
      return refuse(409, 'already_asked')

    let replacement: { id: number, name: string, price: number } | undefined
    if (input.replacementProductId) {
      replacement = await db.selectFrom('products').where('id', '=', Number(input.replacementProductId))
        .where('business_id', '=', Number(business.id)).where('is_available', '=', 1).where('archived_at', 'is', null)
        .select(['id', 'name', 'price']).executeTakeFirst() as typeof replacement
      if (!replacement || Number(replacement.id) === Number(line.product_id))
        return refuse(422, 'replacement_unavailable')
      if (Number(replacement.price) > Number(line.price))
        return refuse(422, 'replacement_dearer')
    }
    else {
      // Leaving out everything is a cancellation, which gives the fees back too.
      const leaving = new Set(earlier.filter(row => row.status === 'removed' || (row.status === 'proposed' && row.replacement_product_id == null)).map(row => Number(row.order_item_id)))
      if (lines.every(item => Number(item.id) === Number(line.id) || leaving.has(Number(item.id))))
        return refuse(409, 'last_dish')
    }

    const deltaCents = (Number(replacement?.price ?? 0) - Number(line.price)) * Math.max(1, Number(line.quantity))
    if (!await settlement(subject, lines, line, deltaCents))
      return refuse(409, 'cannot_reprice')

    await db.insertInto('order_substitutions').values({
      uuid,
      order_id: orderId,
      order_item_id: Number(line.id),
      replacement_product_id: replacement ? Number(replacement.id) : null,
      replacement_name: replacement ? String(replacement.name) : '',
      original_name: String(line.product_name ?? ''),
      delta_cents: deltaCents,
      status: 'proposed',
      note: String(input.note ?? '').trim().slice(0, 300),
    } as never).execute()
    return { ok: true as const, order: subject.order, business, original: String(line.product_name ?? ''), replacement: replacement ? String(replacement.name) : '' }
  }, sqliteWriteOptions())

  if (!created.ok)
    return created

  const orderId = Number(created.order.id)
  await publishTrackingChange(orderId)
  const words = { business: String(created.business.name), dish: created.original, replacement: created.replacement }
  const kind = created.replacement ? 'swap' : 'removal'
  await notifyBuyerOrderMilestone({
    orderId,
    customerId: created.order.customer_id == null ? null : Number(created.order.customer_id),
    trackingToken: String(created.order.tracking_token ?? ''),
    businessName: words.business,
    stage: `sub_${uuid.slice(0, 8)}`,
    headline: locale => translateFor(`substitutions.notify_${kind}_title`, locale, words),
    detail: locale => translateFor(`substitutions.notify_${kind}_body`, locale, words),
  })
  return { ok: true, substitution: (await orderSubstitutionsFor(orderId)).find(row => row.uuid === uuid)! }
}

/** The kitchen found the dish after all, or wants to ask something else. */
export async function withdrawSubstitution(businessSlug: string, orderId: number, uuid: string): Promise<{ ok: true } | Refused<404 | 409>> {
  if (!await kitchenOrder(businessSlug, orderId))
    return { ok: false, status: 404, reason: t('substitutions.order_missing') }
  const withdrawn = await db.updateTable('order_substitutions').set({ status: 'withdrawn', updated_at: new Date().toISOString() } as never)
    .where('uuid', '=', uuid).where('order_id', '=', orderId).where('status', '=', 'proposed').returning('id').executeTakeFirst()
  if (!withdrawn)
    return { ok: false, status: 409, reason: t('substitutions.already_answered') }
  await publishTrackingChange(orderId)
  return { ok: true }
}

export async function respondToSubstitution(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
  substitutionUuid: string,
  accept: boolean,
): Promise<{ ok: true, substitution: OrderSubstitutionRecord, creditIssuedCents: number } | Refused<403 | 404 | 409>> {
  const refuse = <S extends 403 | 404 | 409>(status: S, key: string) => ({ ok: false as const, status, reason: t(`substitutions.${key}`) })
  const order = await db.selectFrom('orders').where('tracking_token', '=', trackingToken)
    .select(['id', 'customer_id']).executeTakeFirst() as { id: number, customer_id: number | null } | undefined
  if (!order)
    return refuse(404, 'order_missing')
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!order.customer_id || !customerIds.includes(Number(order.customer_id)))
    return refuse(403, 'buyer_only')
  const orderId = Number(order.id)

  const result = await db.transaction(async () => {
    const subject = await subjectById(orderId)
    if (!subject || !OPEN.includes(String(subject.order.status)))
      return refuse(409, 'too_late_buyer')
    const sub = await db.selectFrom('order_substitutions').where('uuid', '=', substitutionUuid).where('order_id', '=', orderId)
      .selectAll().executeTakeFirst() as Record<string, unknown> | undefined
    if (!sub)
      return refuse(404, 'order_missing')
    if (sub.status !== 'proposed')
      return refuse(409, 'already_answered')

    let credit = { creditCents: 0, taxCents: 0 }
    if (accept) {
      const lines = await orderLines(orderId)
      const line = lines.find(item => Number(item.id) === Number(sub.order_item_id))
      const money = line && await settlement(subject, lines, line, Number(sub.delta_cents))
      if (!line || !money)
        return refuse(409, 'cannot_reprice')

      if (sub.replacement_product_id != null) {
        await db.updateTable('order_items').set({
          product_id: Number(sub.replacement_product_id),
          product_name: String(sub.replacement_name),
        } as never).where('id', '=', Number(line.id)).execute()
        // The options chosen belonged to the other dish.
        await db.deleteFrom('order_item_modifiers').where('order_item_id', '=', Number(line.id)).execute()
      }

      if (money.paid) {
        credit = money
        await recordCredit(subject, Number(sub.id), credit)
      }
      else {
        await db.updateTable('order_items').set({ price: Number(line.price) + Number(sub.delta_cents) / Number(line.quantity) } as never)
          .where('id', '=', Number(line.id)).execute()
        await apply(subject, money.priced, { kind: 'items', lines: [] }, String(sub.uuid))
      }
    }

    await db.updateTable('order_substitutions').set({
      status: accept ? (sub.replacement_product_id == null ? 'removed' : 'accepted') : 'declined',
      credit_cents: credit.creditCents,
      tax_credit_cents: credit.taxCents,
      updated_at: new Date().toISOString(),
    } as never).where('id', '=', Number(sub.id)).execute()
    return { ok: true as const, creditIssuedCents: credit.creditCents }
  }, sqliteWriteOptions())

  if (!result.ok)
    return result
  await publishTrackingChange(orderId)
  return { ...result, substitution: (await orderSubstitutionsFor(orderId)).find(row => row.uuid === substitutionUuid)! }
}

/** Credit the buyer, and charge the restaurant for the food and the tax account for tax that was added to it. */
async function recordCredit(subject: Subject, substitutionId: number, credit: { creditCents: number, taxCents: number }): Promise<void> {
  if (credit.creditCents <= 0)
    return
  const { order } = subject
  const orderId = Number(order.id)
  const currency = String(order.currency ?? 'usd')
  await db.insertInto('store_credits').values({
    uuid: crypto.randomUUID(),
    customer_id: Number(order.customer_id),
    business_id: null,
    amount_cents: credit.creditCents,
    currency,
    reason: `Order #${orderId} item substitution credit`,
    order_id: orderId,
  } as never).execute()

  const amounts = issueAmounts(order)
  const taxAdded = amounts.totalCents - amounts.tipCents - amounts.storeTipCents
    > amounts.subtotalCents - amounts.discountCents + amounts.deliveryFeeCents + amounts.serviceFeeCents
  const taxCents = taxAdded ? credit.taxCents : 0
  // The platform holds the credit until the buyer spends it.
  for (const [party_type, party_id, cents] of [['business', Number(order.business_id), credit.creditCents - taxCents], ['tax', 0, taxCents], ['platform', 0, -credit.creditCents]] as const) {
    if (cents === 0)
      continue
    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type,
      party_id,
      kind: 'adjustment',
      amount_cents: -cents,
      currency,
      description: 'Item substitution credit',
      external_reference: `substitution:${substitutionId}`,
    } as never).execute()
  }
}
