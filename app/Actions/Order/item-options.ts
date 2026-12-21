import { db } from '@stacksjs/database/runtime'

/** Read the choices as sold. Counts are per dish, independent of the number of portions on the line. */
export async function itemOptionLabels(itemIds: number[], display: 'board' | 'ticket' | 'receipt'): Promise<Map<number, string[]>> {
  const byItem = new Map<number, string[]>()
  if (itemIds.length === 0)
    return byItem

  const options = await db.selectFrom('order_item_modifiers')
    .where('order_item_id', 'in', itemIds)
    .orderBy('id', 'asc')
    .select(['order_item_id', 'group_name', 'name', 'quantity'])
    .execute()

  // The thermal printer accepts printable ASCII only.
  const times = display === 'ticket' ? 'x' : '×'
  for (const option of options) {
    const itemId = Number(option.order_item_id)
    const labels = byItem.get(itemId) ?? []
    const group = display === 'board' ? `${option.group_name}: ` : ''
    const count = Number(option.quantity)
    const prefix = count > 1 ? `${count}${times} ` : ''
    labels.push(`${group}${prefix}${option.name}`)
    byItem.set(itemId, labels)
  }
  return byItem
}
