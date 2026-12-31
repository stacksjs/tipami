import type { Sql } from '@stacksjs/database/runtime'
import { candidateBatch, matchingLists, matchingTasters, searchCandidates } from '../../Queries/Social/typeahead'
import { discoverySearchWords, foldSearchText, matchesDiscoveryWords, searchVariants } from '../../Shared/discovery-search'
import { menuAvailabilityForBusinesses } from '../Order/menu-availability'
import { searchTypeaheadViaSearchHq } from '../Search/searchhq'
import { visualFor } from '../Business/identity'
import { personMark } from './profile'

/**
 * Fast unified typeahead for the header search bar (`/` or `Cmd+K`).
 * Place and dish suggestions share the directory's accent and word matching.
 */

export interface TypeaheadResult {
  places: Array<{ slug: string, name: string, cuisine: string, city: string, ratingAverage: number, icon: string }>
  dishes: Array<{ name: string, businessSlug: string, businessName: string, priceCents: number, currency: string, availableAtMenuTime: boolean }>
  lists: Array<{ slug: string, title: string, city: string, itemCount: number }>
  tasters: Array<{ handle: string, name: string, city: string, initials: string, hue: number, avatar: string }>
}

export async function globalTypeahead(
  rawQuery: string,
  options: { market?: string, limit?: number } = {},
): Promise<TypeaheadResult> {
  const q = String(rawQuery ?? '').trim()
  const words = discoverySearchWords(q)
  if (q.length < 2 || !words.length)
    return { places: [], dishes: [], lists: [], tasters: [] }

  const escaped = q.replace(/[\\%_]/g, '\\$&')
  const like = `%${escaped}%`
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 5), 1), 10)
  const market = options.market?.trim() || ''

  const [hqHits, listRows, tasterRows] = await Promise.all([
    searchTypeaheadViaSearchHq(q, { market, limit }),
    matchingLists(like, Math.min(limit, 4)),
    matchingTasters(like, Math.min(limit, 4)),
  ])

  if (hqHits) {
    const availability = await menuAvailabilityForBusinesses([...new Set(hqHits.dishes.map(dish => dish.businessId))], new Date())
    return {
      places: hqHits.places,
      dishes: hqHits.dishes.map(dish => ({
        name: dish.name,
        businessSlug: dish.businessSlug,
        businessName: dish.businessName,
        priceCents: dish.priceCents,
        currency: dish.currency,
        availableAtMenuTime: availability.get(dish.businessId)?.available(dish.id, dish.categoryId) ?? true,
      })),
      lists: listRows.map(row => ({
        slug: String(row.slug),
        title: String(row.title),
        city: String(row.city ?? ''),
        itemCount: Number(row.item_count ?? 0),
      })),
      tasters: tasterRows.map((row) => {
        const name = String(row.name ?? '')
        return {
          handle: String(row.handle),
          name,
          city: String(row.city ?? ''),
          ...personMark(name),
        }
      }),
    }
  }

  // SQLite folds ASCII only. Narrow on the first word, retaining every
  // non-ASCII candidate, then match all words before limiting suggestions.
  const variants = searchVariants(words[0]!)
  const { places, dishes } = searchCandidates(market, variants)

  async function firstMatches(query: Sql) {
    const result = []
    const batchSize = 256
    for (let offset = 0; ; offset += batchSize) {
      const batch = await candidateBatch(query, batchSize, offset)
      for (const row of batch) {
        if (matchesDiscoveryWords(words, foldSearchText(String(row.search_text))))
          result.push(row)
        if (result.length === limit)
          return result
      }
      if (batch.length < batchSize)
        return result
    }
  }

  const [placeRows, dishRows] = await Promise.all([
    firstMatches(places),
    firstMatches(dishes),
  ])

  const availability = await menuAvailabilityForBusinesses([...new Set(dishRows.map(row => Number(row.business_id)))], new Date())

  return {
    places: placeRows.map((row) => {
      const visual = visualFor({ name: row.name, slug: row.slug, type: row.type, cuisine: row.cuisine })
      return {
        slug: String(row.slug),
        name: String(row.name),
        cuisine: String(row.cuisine ?? ''),
        city: String(row.city ?? ''),
        ratingAverage: Number(row.rating_average ?? 0),
        icon: visual.icon,
      }
    }),
    dishes: dishRows.map(row => ({
      name: String(row.name),
      businessSlug: String(row.business_slug),
      businessName: String(row.business_name),
      priceCents: Number(row.price_cents ?? 0),
      currency: String(row.currency || 'usd'),
      availableAtMenuTime: availability.get(Number(row.business_id))?.available(Number(row.id), Number(row.category_id)) ?? true,
    })),
    lists: listRows.map(row => ({
      slug: String(row.slug),
      title: String(row.title),
      city: String(row.city ?? ''),
      itemCount: Number(row.item_count ?? 0),
    })),
    tasters: tasterRows.map((row) => {
      const name = String(row.name ?? '')
      return {
        handle: String(row.handle),
        name,
        city: String(row.city ?? ''),
        ...personMark(name),
      }
    }),
  }
}
