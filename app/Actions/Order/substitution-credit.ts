import type { Compensation, OrderLine } from './issue-allocation'
import { db } from '@stacksjs/database/runtime'

/**
 * What a paid order's buyer already got back for dishes the kitchen swapped or
 * left out.
 *
 * The order and its lines keep what was paid for them. Anything that works out
 * how much is left to give back, a problem report or a stamp, counts these
 * credits first, or the same dish would be paid back twice.
 */
export interface SubstitutionCredits {
  /** One entry per credit, shaped like an earlier report. A removed dish is covered whole. */
  prior: Array<Compensation & { category: 'missing_item' | 'wrong_item', affected_items_json: string, requested_cents: number }>
  /** What a swapped line was reduced by, by order item. */
  reductions: Map<number, number>
}

export async function substitutionCredits(orderId: number): Promise<SubstitutionCredits> {
  const rows = await db.unsafe(`
    SELECT sub.order_item_id, sub.status, sub.delta_cents, sub.credit_cents, sub.tax_credit_cents, item.quantity
    FROM order_substitutions AS sub JOIN order_items AS item ON item.id = sub.order_item_id
    WHERE sub.order_id = ? AND sub.status IN ('accepted', 'removed') AND sub.credit_cents > 0
  `, [orderId]).execute() as Array<{ order_item_id: number, status: string, delta_cents: number, credit_cents: number, tax_credit_cents: number, quantity: number }>

  const reductions = new Map<number, number>()
  const prior = rows.map((row) => {
    const removed = row.status === 'removed'
    if (!removed)
      reductions.set(Number(row.order_item_id), Math.abs(Number(row.delta_cents)))
    return {
      category: removed ? 'missing_item' as const : 'wrong_item' as const,
      affected_items_json: JSON.stringify(removed ? [{ orderItemId: Number(row.order_item_id), quantity: Number(row.quantity), cents: 0 }] : []),
      approved_cents: Number(row.credit_cents),
      requested_cents: Number(row.credit_cents),
      tax_refund_cents: Number(row.tax_credit_cents),
      fee_refund_cents: 0,
    }
  })
  return { prior, reductions }
}

/** The order's lines, each knowing how much of its price already went back. */
export function creditedLines(lines: OrderLine[], credits: SubstitutionCredits): OrderLine[] {
  return lines.map(line => ({ ...line, creditedCents: credits.reductions.get(Number(line.id)) ?? 0 }))
}

/** The order items the kitchen left out with the buyer's agreement. */
export async function removedItemIds(orderIds: number[]): Promise<Set<number>> {
  if (!orderIds.length)
    return new Set()
  const rows = await db.selectFrom('order_substitutions').where('order_id', 'in', orderIds).where('status', '=', 'removed')
    .select(['order_item_id']).execute() as Array<{ order_item_id: number }>
  return new Set(rows.map(row => Number(row.order_item_id)))
}
