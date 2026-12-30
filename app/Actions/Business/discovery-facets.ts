import { db } from '@stacksjs/database'
import { boundingBox } from './geo'
import type { BusinessSearchPage, BusinessSearchQuery } from './search'
import { searchBusinessPage, withinRadius } from './search'

/**
 * What a region holds, counted for the Discover filters: how many places of
 * each type, which cuisines, and how they spread over the price tiers.
 *
 * Counted over every listed place in the region, not over the filtered
 * results, because the filters are built from it: a type tile or a cuisine
 * that vanished whenever another filter was on would take away the way back.
 *
 * SQL reads the region's bounding box with the five columns the counts need;
 * the exact circle and the tallies run over those rows here, with the same
 * circle the search uses, so "All (412)" and an unfiltered list of 412 agree
 * to the place. (SQLite has no trigonometry everywhere this runs, so the
 * circle cannot move into the query without becoming a different circle.)
 */

export interface DiscoveryFacets {
  /** Every listed place in the region. */
  total: number
  /** Each type present, most places first. */
  types: Array<{ type: string, count: number }>
  /**
   * Each cuisine named by more than one place, most places first. `cuisine`
   * is free text out of open data ("Mexican, Tacos"), so it is split on
   * commas and each part counted; a cuisine only one place has would be a
   * filter that narrows to a single result.
   */
  cuisines: Array<{ value: string, label: string, count: number }>
  /** How many places sit in each of the four price tiers, a missing tier read as the middle one. */
  priceTiers: Array<{ tier: number, count: number }>
  /** The region's mean price tier, rounded, or null for an empty region. */
  averagePriceTier: number | null
}

export async function discoveryFacets(area: { latitude: number, longitude: number, radiusMeters: number }): Promise<DiscoveryFacets> {
  const centre = { latitude: area.latitude, longitude: area.longitude }
  const box = boundingBox(centre, area.radiusMeters)
  const rows = await db.selectFrom('businesses')
    .select(['type', 'cuisine', 'price_tier', 'latitude', 'longitude'])
    .where('deleted_at', 'is', null)
    .where('latitude', '>=', box.minLatitude).where('latitude', '<=', box.maxLatitude)
    .where('longitude', '>=', box.minLongitude).where('longitude', '<=', box.maxLongitude)
    .execute()

  return tallyFacets(withinRadius(rows, centre, area.radiusMeters).map(({ row }) => row))
}

/** The counts over a set of rows; see DiscoveryFacets. */
export function tallyFacets(rows: Array<Record<string, unknown>>): DiscoveryFacets {
  const types = new Map<string, number>()
  const cuisines = new Map<string, { value: string, label: string, count: number }>()
  const tiers = [0, 0, 0, 0]
  let tierSum = 0

  for (const row of rows) {
    const type = String(row.type ?? '')
    types.set(type, (types.get(type) ?? 0) + 1)

    const counted = new Set<string>()
    for (const part of String(row.cuisine ?? '').split(',')) {
      const label = part.trim()
      if (!label)
        continue
      const value = label.toLowerCase()
      if (counted.has(value))
        continue
      counted.add(value)
      const seen = cuisines.get(value)
      cuisines.set(value, { value, label: seen?.label ?? label, count: (seen?.count ?? 0) + 1 })
    }

    const tier = Math.max(1, Math.min(4, Number(row.price_tier) || 2))
    tiers[tier - 1] = (tiers[tier - 1] ?? 0) + 1
    tierSum += tier
  }

  return {
    total: rows.length,
    types: [...types.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)),
    cuisines: [...cuisines.values()]
      .filter(entry => entry.count > 1)
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    priceTiers: tiers.map((count, index) => ({ tier: index + 1, count })),
    averagePriceTier: rows.length > 0 ? Math.max(1, Math.min(4, Math.round(tierSum / rows.length))) : null,
  }
}

/**
 * What the Discover view renders before the browser takes over: the first
 * page of the search and the region's counts, read together (the view can
 * await once).
 */
export async function discoveryFirstPage(
  query: BusinessSearchQuery,
  area: { latitude: number, longitude: number, radiusMeters: number },
): Promise<{ page: BusinessSearchPage, facets: DiscoveryFacets }> {
  const [page, facets] = await Promise.all([searchBusinessPage(query), discoveryFacets(area)])
  return { page, facets }
}
