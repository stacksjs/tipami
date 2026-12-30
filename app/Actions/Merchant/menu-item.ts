import { db, sqliteWriteOptions } from '@stacksjs/database'
import { menuSectionsFor } from '../../Queries/Merchant/menu-item'
import { queueSearchHqDishSync } from '../Search/searchhq'
import { optionPricesFit } from './menu-options'

type MenuItemFailure = 'invalid' | 'missing' | 'section' | 'invalid_price' | 'conflict' | 'archived'
type MenuItemChange = { id: number } | { reason: MenuItemFailure }

interface MenuItemInput {
  name: string
  description: string
  priceCents: number
  prepMinutes: number
  categoryId: number | null
  newSection: string
}

const requestIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

function readInput(value: unknown): MenuItemInput | null {
  if (!value || typeof value !== 'object')
    return null

  const { name, description, priceCents, prepMinutes, categoryId, newSection } = value as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100
    || typeof description !== 'string' || description.trim().length > 500
    || typeof priceCents !== 'number' || !Number.isSafeInteger(priceCents) || priceCents < 1 || priceCents > 100_000
    || typeof prepMinutes !== 'number' || !Number.isSafeInteger(prepMinutes) || prepMinutes < 1 || prepMinutes > 240
    || (categoryId !== null && (typeof categoryId !== 'number' || !Number.isSafeInteger(categoryId) || categoryId < 1))
    || typeof newSection !== 'string' || newSection.trim().length > 50 || (newSection.trim() && categoryId !== null))
    return null

  return { name: name.trim(), description: description.trim(), priceCents, prepMinutes, categoryId, newSection: newSection.trim() }
}

async function partner(slug: string) {
  return await db.selectFrom('businesses').where('slug', '=', slug).where('is_partner', '=', 1).where('deleted_at', 'is', null)
    .select(['id', 'name', 'market_id']).executeTakeFirst()
}

async function itemFor(businessId: number, id: number) {
  return await db.selectFrom('products').where('id', '=', id).where('business_id', '=', businessId)
    .select(['id', 'name', 'description', 'price', 'preparation_time', 'category_id', 'is_available', 'archived_at']).executeTakeFirst()
}

export { menuSectionsFor }

/** What the item editor loads: the business, its menu sections and the item when there is one. */
export type MenuItemEditorView = NonNullable<Awaited<ReturnType<typeof menuItemEditor>>>

export async function menuItemEditor(slug: string, itemId?: number) {
  const business = await partner(slug)
  if (!business)
    return null

  const businessId = Number(business.id)
  const item = itemId === undefined ? undefined : await itemFor(businessId, itemId)
  if (itemId !== undefined && !item)
    return null

  const market = await db.selectFrom('markets').where('id', '=', Number(business.market_id)).select('currency').executeTakeFirst()
  const sections = await menuSectionsFor(businessId)
  return {
    business: { name: String(business.name), currency: typeof market?.currency === 'string' ? market.currency : 'usd' },
    sections: sections.map(({ id, name }) => ({ id, name })),
    item: item ? {
      id: Number(item.id), name: String(item.name), description: String(item.description ?? ''), priceCents: Number(item.price),
      prepMinutes: Number(item.preparation_time), categoryId: item.category_id == null ? null : Number(item.category_id),
      isAvailable: Number(item.is_available) === 1, archived: item.archived_at != null,
    } : null,
  }
}

async function sectionForDraft(businessId: number, input: MenuItemInput): Promise<number | null | undefined> {
  if (!input.newSection && input.categoryId === null)
    return null

  const sections = await menuSectionsFor(businessId)
  if (!input.newSection)
    return sections.find(section => section.id === input.categoryId)?.id

  const name = input.newSection
  const existing = sections.find(section => section.name.toLowerCase() === name.toLowerCase())
  if (existing)
    return existing.id

  const uuid = crypto.randomUUID()
  const section = await db.insertInto('categories').values({
    uuid, name, slug: uuid, business_id: businessId, is_active: 1,
    display_order: Math.max(0, ...sections.map(section => section.display_order)) + 1,
  }).returning('id').executeTakeFirstOrThrow()
  return Number(section.id)
}

export async function saveMenuItem(slug: string, value: unknown, target: { id: number } | { requestId: unknown }): Promise<MenuItemChange> {
  const input = readInput(value)
  const requestId = 'requestId' in target && typeof target.requestId === 'string' && requestIdPattern.test(target.requestId)
    ? target.requestId.toLowerCase()
    : null
  if (!input || ('requestId' in target && !requestId))
    return { reason: 'invalid' }

  const result = await db.transaction(async () => {
    const business = await partner(slug)
    if (!business)
      return { reason: 'missing' as const }

    const businessId = Number(business.id)
    const item = 'id' in target ? await itemFor(businessId, target.id) : undefined
    if ('id' in target && !item)
      return { reason: 'missing' as const }
    if (item?.archived_at != null)
      return { reason: 'archived' as const }

    if (requestId) {
      const saved = await db.selectFrom('products').where('uuid', '=', requestId).select(['id', 'business_id']).executeTakeFirst()
      if (saved)
        return Number(saved.business_id) === businessId ? { id: Number(saved.id) } : { reason: 'conflict' as const }
    }

    if (item && Number(item.price) !== input.priceCents && !await optionPricesFit(Number(item.id), input.priceCents))
      return { reason: 'invalid_price' as const }

    const categoryId = await sectionForDraft(businessId, input)
    if (categoryId === undefined)
      return { reason: 'section' as const }

    const values = {
      name: input.name, description: input.description, price: input.priceCents,
      preparation_time: input.prepMinutes, category_id: categoryId,
    }
    if (item) {
      const id = Number(item.id)
      if (input.name !== item.name) {
        // Old tickets did not yet store a name. Freeze their visible label
        // before this transaction changes the catalog name they reference.
        await db.updateTable('order_items').set({ product_name: item.name })
          .where('product_id', '=', id).where('product_name', 'is', null).execute()
      }

      await db.updateTable('products').set({ ...values, updated_at: new Date().toISOString() })
        .where('id', '=', id).where('business_id', '=', businessId).execute()
      return { id }
    }

    const created = await db.insertInto('products').values({ ...values, uuid: requestId!, business_id: businessId, is_available: 0 })
      .returning('id').executeTakeFirstOrThrow()
    return { id: Number(created.id) }
  }, sqliteWriteOptions())

  if ('id' in result && typeof result.id === 'number')
    queueSearchHqDishSync(result.id)
  return result
}

export async function archiveMenuItem(slug: string, itemId: number, archived: unknown): Promise<MenuItemChange> {
  if (typeof archived !== 'boolean')
    return { reason: 'invalid' }

  const result = await db.transaction(async () => {
    const business = await partner(slug)
    if (!business)
      return { reason: 'missing' as const }

    const businessId = Number(business.id)
    const item = await itemFor(businessId, itemId)
    if (!item)
      return { reason: 'missing' as const }
    if ((item.archived_at != null) === archived)
      return { id: itemId }

    const now = new Date().toISOString()
    await db.updateTable('products').set({ is_available: 0, archived_at: archived ? now : null, updated_at: now })
      .where('id', '=', itemId).where('business_id', '=', businessId).execute()
    return { id: itemId }
  }, sqliteWriteOptions())

  if ('id' in result && typeof result.id === 'number')
    queueSearchHqDishSync(result.id)
  return result
}
