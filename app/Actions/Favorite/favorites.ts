import { db, sqliteWriteOptions } from '@stacksjs/database'
import type { BusinessVisual } from '../Business/identity'
import { visualFor } from '../Business/identity'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'
import { t } from '../Locale/translate'

/**
 * Saved places.
 *
 * Unlike a review, a favourite says nothing about the business and is visible
 * only to the person who saved it, so a real listing can be saved as freely as
 * an invented partner. That asymmetry is deliberate: the guard exists to stop
 * words being put in a real restaurant's mouth, not to stop somebody
 * remembering it.
 */

export async function toggleFavorite(
  businessSlug: string,
  visitorToken: unknown,
  userId?: number | null,
  saved?: boolean,
): Promise<{ ok: boolean, saved?: boolean, reason?: string }> {
  return await db.transaction(async () => {
    const business = await db.selectFrom('businesses')
      .where('slug', '=', businessSlug)
      .select(['id', 'deleted_at'])
      .executeTakeFirst()

    if (!business || (business.deleted_at && saved !== false))
      return { ok: false, reason: t('refusals.business_not_listed') }

    const customerId = await customerForBuyer(visitorToken, userId)

    if (customerId === null)
      return { ok: false, reason: t('refusals.buyer_unknown') }

    const customerIds = userId ? await customerIdsForBuyer(visitorToken, userId) : [customerId]
    const matches = db.selectFrom('favorites')
      .where('business_id', '=', Number(business.id))
      .where('customer_id', 'in', customerIds)

    const existing = await matches.select(['id']).execute()
    const shouldSave = saved ?? existing.length === 0

    if (!shouldSave && existing.length > 0) {
      await db.deleteFrom('favorites').where('id', 'in', existing.map(row => Number(row.id))).execute()
    }
    else if (shouldSave && existing.length === 0) {
      await db.insertInto('favorites').values({
        uuid: crypto.randomUUID(),
        business_id: Number(business.id),
        customer_id: customerId,
        note: '',
      } as never).execute()
    }

    return { ok: true, saved: shouldSave }
  }, sqliteWriteOptions())
}

export interface SavedPlace extends BusinessVisual {
  slug: string
  name: string
  type: string
  cuisine: string
  city: string
  priceTier: number
  currency: string
  ratingAverage: number
  ratingCount: number
  isPartner: boolean
  note: string
  savedAt: unknown
  iconClass: string
}

/**
 * The list somebody opens when deciding where to eat, newest first.
 *
 * One query: each saved place joined to its business and market. A place
 * saved from two of the same person's customer rows (a guest browser later
 * linked to the account) is shown once, at its newest save.
 */
export async function favoritesFor(visitorToken: unknown, userId?: number | null): Promise<SavedPlace[]> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)

  if (customerIds.length === 0)
    return []

  const rows = await db.selectFrom('favorites')
    .innerJoin('businesses', 'businesses.id', '=', 'favorites.business_id')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('favorites.customer_id', 'in', customerIds)
    .where('businesses.deleted_at', 'is', null)
    .orderBy('favorites.id', 'desc')
    .select([
      'favorites.business_id', 'favorites.note', 'favorites.created_at',
      'businesses.slug', 'businesses.name', 'businesses.type', 'businesses.cuisine',
      'businesses.city', 'businesses.price_tier', 'markets.currency as currency',
      'businesses.rating_average', 'businesses.rating_count', 'businesses.is_partner',
    ])
    .execute() as Array<Record<string, unknown>>

  const places: SavedPlace[] = []
  const seen = new Set<number>()

  for (const row of rows) {
    const businessId = Number(row.business_id)
    if (seen.has(businessId))
      continue
    seen.add(businessId)

    places.push({
      slug: String(row.slug),
      name: String(row.name),
      type: String(row.type ?? ''),
      cuisine: String(row.cuisine ?? ''),
      city: String(row.city ?? ''),
      priceTier: Number(row.price_tier ?? 2),
      currency: String(row.currency || 'usd'),
      ratingAverage: Number(row.rating_average ?? 0),
      ratingCount: Number(row.rating_count ?? 0),
      isPartner: Number(row.is_partner) === 1,
      note: String(row.note ?? ''),
      savedAt: row.created_at ?? null,
      ...withIconClass(visualFor({
        name: row.name,
        slug: row.slug,
        type: row.type,
        cuisine: row.cuisine,
      })),
    })
  }

  return places
}

/** Which places this browser has saved, as slugs, for marking a list of cards. One query, nothing else loaded. */
export async function savedSlugs(visitorToken: unknown, userId?: number | null): Promise<string[]> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)

  if (customerIds.length === 0)
    return []

  const rows = await db.unsafe(`
    SELECT b.slug, MAX(f.id) AS latest
    FROM favorites f
    JOIN businesses b ON b.id = f.business_id
    WHERE f.customer_id IN (${customerIds.map(() => '?').join(',')}) AND b.deleted_at IS NULL
    GROUP BY b.id
    ORDER BY latest DESC
  `, customerIds).execute() as unknown as Array<{ slug: string }>

  return rows.map(row => String(row.slug))
}

/** How many places this browser has saved, counted rather than loaded. */
export async function savedCount(visitorToken: unknown, userId?: number | null): Promise<number> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)

  if (customerIds.length === 0)
    return 0

  const rows = await db.unsafe(`
    SELECT COUNT(DISTINCT f.business_id) AS total
    FROM favorites f
    JOIN businesses b ON b.id = f.business_id
    WHERE f.customer_id IN (${customerIds.map(() => '?').join(',')}) AND b.deleted_at IS NULL
  `, customerIds).execute() as unknown as Array<{ total?: number }>

  return Number(rows[0]?.total ?? 0)
}

/** The full class, since a class assembled in a template is never generated. */
function withIconClass(visual: BusinessVisual) {
  return { ...visual, iconClass: `i-hugeicons-${visual.icon}` }
}
