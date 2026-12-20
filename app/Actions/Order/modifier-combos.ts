import { cache } from '@stacksjs/cache'
import { db } from '@stacksjs/database'
import { log } from '@stacksjs/logging'

export interface ModifierCombo {
  /** The modifiers chosen together on one order line, sorted ascending. */
  modifierIds: number[]
  /** How many different buyers ordered the dish this way. */
  count: number
}

/** How many of a dish's most recent customised order lines are counted. */
export const COMBO_WINDOW = 200

/** A combination ordered by fewer buyers than this is a preference, not a "most popular" choice. */
export const COMBO_MIN_BUYERS = 2

/** Seconds a product's counted combinations are reused before they are counted again. */
export const COMBO_CACHE_SECONDS = 300

const cacheKey = (productId: number) => `menu:modifier-combos:${productId}`

/**
 * The ways each dish has actually been ordered, for the "Most popular" presets.
 *
 * A combination is the set of modifiers on one order line, in any order. Each
 * is counted once per buyer over the dish's `COMBO_WINDOW` most recent
 * customised lines on orders that were not cancelled or refunded, so the
 * figure means what the label says ("20+ people") and follows what people
 * order now rather than a year ago.
 *
 * Counting reads every modifier of those lines, so each dish's result is kept
 * for `COMBO_CACHE_SECONDS` and a menu render counts only the dishes it does
 * not have. A failure is logged and reads as no history, which shows no
 * presets rather than a wrong one.
 */
export async function modifierCombos(productIds: readonly number[]): Promise<Map<number, ModifierCombo[]>> {
  const result = new Map<number, ModifierCombo[]>()
  const ids = [...new Set(productIds.filter(id => Number.isSafeInteger(id) && id > 0))]
  if (!ids.length)
    return result

  try {
    const cached = await cache.mget<ModifierCombo[]>(ids.map(cacheKey))
    const missing: number[] = []
    for (const id of ids) {
      const hit = cached[cacheKey(id)]
      if (Array.isArray(hit))
        result.set(id, hit)
      else
        missing.push(id)
    }
    if (!missing.length)
      return result

    const counted = await countCombos(missing)
    await cache.mset(missing.map(id => ({ key: cacheKey(id), value: counted.get(id) ?? [], ttl: COMBO_CACHE_SECONDS })))
    for (const id of missing)
      result.set(id, counted.get(id) ?? [])
    return result
  }
  catch (error) {
    log.error('Popular modifier combinations could not be counted', { productIds: ids, error })
    return new Map()
  }
}

async function countCombos(productIds: number[]): Promise<Map<number, ModifierCombo[]>> {
  const marks = productIds.map(() => '?').join(',')
  const rows = await db.unsafe(`
    WITH recent AS (
      SELECT order_items.id, order_items.product_id, orders.id AS order_id, orders.customer_id,
        ROW_NUMBER() OVER (PARTITION BY order_items.product_id ORDER BY order_items.id DESC) AS recency
      FROM order_items
      JOIN orders ON orders.id = order_items.order_id
      WHERE order_items.product_id IN (${marks})
        AND orders.status NOT IN ('CANCELLED', 'REFUNDED')
        AND EXISTS (
          SELECT 1 FROM order_item_modifiers
          WHERE order_item_modifiers.order_item_id = order_items.id AND order_item_modifiers.modifier_id IS NOT NULL
        )
    )
    SELECT recent.id AS item_id, recent.product_id, recent.order_id, recent.customer_id, order_item_modifiers.modifier_id
    FROM recent
    JOIN order_item_modifiers ON order_item_modifiers.order_item_id = recent.id
    WHERE recent.recency <= ${COMBO_WINDOW} AND order_item_modifiers.modifier_id IS NOT NULL
  `, productIds).execute() as Array<{ item_id: number, product_id: number, order_id: number, customer_id: number | null, modifier_id: number }>

  const lines = new Map<number, { productId: number, buyer: string, modifierIds: Set<number> }>()
  for (const row of rows) {
    const itemId = Number(row.item_id)
    const line = lines.get(itemId) ?? {
      productId: Number(row.product_id),
      // An order with no customer row is still one buyer.
      buyer: row.customer_id == null ? `order:${row.order_id}` : `customer:${row.customer_id}`,
      modifierIds: new Set<number>(),
    }
    line.modifierIds.add(Number(row.modifier_id))
    lines.set(itemId, line)
  }

  const buyersByCombo = new Map<number, Map<string, { modifierIds: number[], buyers: Set<string> }>>()
  for (const line of lines.values()) {
    const modifierIds = [...line.modifierIds].sort((a, b) => a - b)
    const key = modifierIds.join(',')
    const combos = buyersByCombo.get(line.productId) ?? new Map()
    const combo = combos.get(key) ?? { modifierIds, buyers: new Set<string>() }
    combo.buyers.add(line.buyer)
    combos.set(key, combo)
    buyersByCombo.set(line.productId, combos)
  }

  const result = new Map<number, ModifierCombo[]>()
  for (const [productId, combos] of buyersByCombo) {
    result.set(productId, [...combos.values()]
      .filter(combo => combo.buyers.size >= COMBO_MIN_BUYERS)
      .map(combo => ({ modifierIds: combo.modifierIds, count: combo.buyers.size }))
      .sort((a, b) => b.count - a.count || a.modifierIds.length - b.modifierIds.length || a.modifierIds.join(',').localeCompare(b.modifierIds.join(','))))
  }
  return result
}
