import type { OrderIssueCategory, ReportIssueInput } from './issues'

export interface IssueOrderAmounts {
  subtotalCents: number
  discountCents: number
  taxCents: number
  deliveryFeeCents: number
  serviceFeeCents: number
  tipCents: number
  storeTipCents: number
  totalCents: number
}

export interface OrderLine {
  id: number
  price: number
  quantity: number
  /** What a cheaper replacement already gave back for the whole line. */
  creditedCents?: number
}

interface AffectedLine {
  orderItemId: number
  quantity: number
  cents: number
}

interface PriorIssue {
  category: OrderIssueCategory
  affected_items_json: string
  approved_cents: number
  requested_cents: number
  tax_refund_cents: number
  fee_refund_cents: number
}

function proportionalDelta(before: number, amount: number, total: number, share: number): number {
  if (total <= 0 || amount <= 0)
    return 0
  return Math.round((before + amount) * share / total) - Math.round(before * share / total)
}

export function parseAffectedItems(json: string): AffectedLine[] | null {
  try {
    const lines = JSON.parse(json)
    if (Array.isArray(lines) && lines.every(line => line && Number.isSafeInteger(line.orderItemId)
      && Number.isSafeInteger(line.quantity) && line.quantity > 0))
      return lines
  }
  catch {}
  return null
}

/** The order's verified money split, or null when its recorded amounts do not add up. */
function orderAmounts(order: IssueOrderAmounts) {
  const paidFoodCents = order.subtotalCents - order.discountCents
  const taxableCents = paidFoodCents + order.deliveryFeeCents + order.serviceFeeCents
  // The recorded total discriminates inclusive and exclusive tax, even if a
  // restaurant moved to another market after the order was placed.
  const addedTaxCents = order.totalCents - taxableCents - order.tipCents - order.storeTipCents
  if (Object.values(order).some(value => !Number.isSafeInteger(value) || value < 0)
    || paidFoodCents < 0 || (addedTaxCents !== 0 && addedTaxCents !== order.taxCents)
    || (addedTaxCents === 0 && order.taxCents > taxableCents))
    return null
  return { paidFoodCents, taxableCents, addedTaxCents }
}

export type Compensation = Pick<PriorIssue, 'approved_cents' | 'tax_refund_cents' | 'fee_refund_cents'>

/** What earlier reports already gave back, and how much of the food is still unpaid-back. */
function compensated(amounts: NonNullable<ReturnType<typeof orderAmounts>>, issues: Compensation[]) {
  let priorAmount = 0
  let priorTax = 0
  let priorFees = 0
  for (const issue of issues) {
    priorAmount += Number(issue.approved_cents)
    priorTax += Number(issue.tax_refund_cents)
    priorFees += Number(issue.fee_refund_cents)
  }
  const priorTaxable = Math.max(0, priorAmount - (amounts.addedTaxCents > 0 ? priorTax : 0))
  const remainingFood = Math.max(0, amounts.paidFoodCents - Math.max(0, priorTaxable - priorFees))
  return { priorAmount, priorTax, priorFees, priorTaxable, remainingFood }
}

/**
 * Whether the reports already paid back cover every cent the buyer paid for
 * the food: the order was, in effect, refunded in full. Counted the same way
 * `allocateOrderIssue` counts what is left to claim. False for an order whose
 * amounts do not add up, or that had no food to pay for.
 */
export function foodFullyCompensated(order: IssueOrderAmounts, issues: Compensation[]): boolean {
  const amounts = orderAmounts(order)
  if (!amounts || amounts.paidFoodCents <= 0)
    return false
  return compensated(amounts, issues).remainingFood === 0
}

/**
 * What the buyer paid for `cents` of one line's menu price: its share of any
 * discount taken off, and its tax added. Null when the order's amounts do not
 * add up or nothing is left to give back.
 */
export function allocateLineCredit(order: IssueOrderAmounts, items: OrderLine[], prior: Compensation[], itemId: number, cents: number): { creditCents: number, taxCents: number } | null {
  const amounts = orderAmounts(order)
  const index = items.findIndex(item => Number(item.id) === itemId)
  if (!amounts || index < 0 || cents <= 0)
    return null
  const offset = items.slice(0, index).reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0)
  const { priorAmount, priorTax, priorTaxable, remainingFood } = compensated(amounts, prior)
  const food = Math.min(remainingFood, proportionalDelta(offset, cents, order.subtotalCents, amounts.paidFoodCents))
  const taxCents = Math.min(Math.max(0, order.taxCents - priorTax), proportionalDelta(priorTaxable, food, amounts.taxableCents, order.taxCents))
  const creditCents = Math.min(order.totalCents - priorAmount, food + (amounts.addedTaxCents > 0 ? taxCents : 0))
  return creditCents > 0 ? { creditCents, taxCents } : null
}

/** An `orders` row's money, as the allocation reads it. */
export function issueAmounts(order: Record<string, unknown>): IssueOrderAmounts {
  return {
    subtotalCents: Number(order.subtotal_cents ?? 0),
    discountCents: Number(order.discount_amount ?? 0),
    taxCents: Number(order.tax_amount ?? 0),
    deliveryFeeCents: Number(order.delivery_fee ?? 0),
    serviceFeeCents: Number(order.service_fee_cents ?? 0),
    tipCents: Number(order.tip_amount ?? 0),
    storeTipCents: Number(order.store_tip_cents ?? 0),
    totalCents: Number(order.total_amount ?? 0),
  }
}

export function allocateOrderIssue(
  order: IssueOrderAmounts,
  items: OrderLine[],
  prior: PriorIssue[],
  input: Pick<ReportIssueInput, 'category' | 'affectedItems'>,
): {
  ok: true
  requestedCents: number
  taxRefundCents: number
  feeRefundCents: number
  affectedItems: AffectedLine[]
} | { ok: false, status: 409 | 422, reason: string } {
  const { subtotalCents, taxCents, deliveryFeeCents, serviceFeeCents, totalCents } = order
  const amounts = orderAmounts(order)
  if (!amounts)
    return { ok: false, status: 409, reason: 'The original order amounts could not be verified.' }
  const { paidFoodCents, taxableCents, addedTaxCents } = amounts

  const reservedQuantities = new Map<number, number>()
  let priorGoodwill = false
  for (const issue of prior) {
    const lines = parseAffectedItems(issue.affected_items_json)
    if (!lines)
      return { ok: false, status: 409, reason: 'Earlier reports for this order could not be verified.' }
    for (const line of lines)
      reservedQuantities.set(line.orderItemId, (reservedQuantities.get(line.orderItemId) ?? 0) + line.quantity)
    priorGoodwill ||= issue.category === 'cold_or_late' && lines.length === 0
  }
  const { priorAmount, priorTax, priorFees, priorTaxable, remainingFood } = compensated(amounts, prior.map(issue => ({
    ...issue, approved_cents: Number(issue.approved_cents || issue.requested_cents),
  })))
  const affectedItems: AffectedLine[] = []
  let itemRefundCents = 0
  if (input.category === 'never_delivered') {
    itemRefundCents = remainingFood
  }
  else if (input.category === 'cold_or_late' && !input.affectedItems?.length) {
    if (priorGoodwill)
      return { ok: false, status: 409, reason: 'A cold or late order report already covers this order.' }
    itemRefundCents = Math.min(1500, Math.round(paidFoodCents * 0.25))
  }
  else {
    // Divide the order-level discount over the original sorted line amounts.
    // Rounding at consecutive boundaries conserves cents across reports.
    const itemsById = new Map<number, OrderLine & { offset: number }>()
    let offset = 0
    for (const item of items) {
      itemsById.set(Number(item.id), { ...item, offset })
      offset += Number(item.price) * Number(item.quantity)
    }
    for (const selection of input.affectedItems ?? []) {
      const line = itemsById.get(selection?.orderItemId)
      if (!line)
        return { ok: false, status: 422, reason: 'Select affected items from your order.' }
      const orderedQuantity = Number(line.quantity)
      const quantity = selection.quantity === undefined ? orderedQuantity : selection.quantity
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > orderedQuantity)
        return { ok: false, status: 422, reason: 'Choose a quantity between one and the number ordered.' }
      const reserved = reservedQuantities.get(Number(line.id)) ?? 0
      if (quantity > orderedQuantity - reserved)
        return { ok: false, status: 409, reason: 'An earlier report already covers some of the selected items.' }

      itemsById.delete(Number(line.id))
      const worth = (count: number) => count * Number(line.price) - Math.round(Number(line.creditedCents ?? 0) * count / orderedQuantity)
      const cents = proportionalDelta(line.offset + worth(reserved), worth(reserved + quantity) - worth(reserved), subtotalCents, paidFoodCents)
      itemRefundCents += cents
      affectedItems.push({ orderItemId: Number(line.id), quantity, cents })
    }
    if (!affectedItems.length)
      return { ok: false, status: 422, reason: 'Select at least one affected item from your order.' }
  }

  const feeEntitlement = input.category === 'never_delivered'
    ? deliveryFeeCents + serviceFeeCents
    : input.category === 'damaged_in_transit' ? deliveryFeeCents : 0
  const feeRefundCents = Math.max(0, feeEntitlement - priorFees)
  const payableFood = Math.min(itemRefundCents, remainingFood)
  if (payableFood < itemRefundCents && affectedItems.length) {
    // Record the payable portion on each line if an earlier whole-order credit
    // has consumed part of the order-wide food balance.
    let before = 0
    for (const line of affectedItems.sort((a, b) => a.orderItemId - b.orderItemId)) {
      const quoted = line.cents
      line.cents = proportionalDelta(before, quoted, itemRefundCents, payableFood)
      before += quoted
    }
  }
  const requestedTaxable = payableFood + feeRefundCents
  const taxRefundCents = Math.min(
    Math.max(0, taxCents - priorTax),
    proportionalDelta(priorTaxable, requestedTaxable, taxableCents, taxCents),
  )
  const requestedCents = requestedTaxable + (addedTaxCents > 0 ? taxRefundCents : 0)
  if (requestedCents <= 0 || requestedCents > totalCents - priorAmount)
    return { ok: false, status: 409, reason: 'There is no remaining amount to compensate for this report.' }

  return { ok: true, requestedCents, taxRefundCents, feeRefundCents, affectedItems }
}
