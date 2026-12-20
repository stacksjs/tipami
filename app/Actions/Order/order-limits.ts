/**
 * The bounds on a basket.
 *
 * In a file of their own, with nothing imported, because the server enforces
 * them (api.ts, place.ts, group.ts) and the basket steppers in the browser and
 * the native app must not offer what the server refuses. A second copy of a
 * limit is a limit that drifts: the API once clamped to 99 while placement
 * clamped to 50, so a line of 75 was quietly charged as 50.
 */

/** The most of one item a single order line may carry. */
export const MAX_LINE_QUANTITY = 50

/** The most lines one order may carry. */
export const MAX_ORDER_LINES = 50

/**
 * A requested quantity as a whole number within the limits, or null.
 *
 * Out-of-range quantities are refused rather than clamped: the buyer sees one
 * price and is charged for another the moment a server quietly rewrites it.
 */
export function lineQuantity(value: unknown): number | null {
  const quantity = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof quantity === 'number' && Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= MAX_LINE_QUANTITY
    ? quantity
    : null
}
