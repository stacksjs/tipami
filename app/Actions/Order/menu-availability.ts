import {
  decodeAvailabilityWindows,
  evaluateCatalogAvailability,
  parseAvailabilityWindows,
} from '@stacksjs/commerce/availability'
import type { AvailabilityScheduleRow, CatalogAvailabilityIndex } from '@stacksjs/commerce/availability'
import { db } from '@stacksjs/database'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'

export type {
  AvailabilityClock as MenuClock,
  AvailabilityWindow as MenuWindow,
} from '@stacksjs/commerce/availability'

export {
  decodeAvailabilityWindows as decodeMenuWindows,
  parseAvailabilityWindows as menuWindows,
}

export async function menuAvailability(businessId: number, clock: { dayOfWeek: number, minuteOfDay: number }) {
  const rows = await db.selectFrom('menu_availabilities')
    .where('business_id', '=', businessId)
    .select(['product_id', 'category_id', 'windows'])
    .execute()

  return evaluateCatalogAvailability(
    rows.map(row => ({
      productId: row.product_id,
      categoryId: row.category_id,
      windows: row.windows,
    })),
    clock,
  )
}

/** Resolve serving windows only for businesses whose dishes matched the search. */
export async function menuAvailabilityForBusinesses(ids: number[], now: Date): Promise<Map<number, CatalogAvailabilityIndex>> {
  const indexes = new Map<number, CatalogAvailabilityIndex>()
  for (let offset = 0; offset < ids.length; offset += 450) {
    const rows = await db.selectFrom('menu_availabilities')
      .innerJoin('businesses', 'businesses.id', '=', 'menu_availabilities.business_id')
      .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
      .where('menu_availabilities.business_id', 'in', ids.slice(offset, offset + 450))
      .select(['menu_availabilities.business_id', 'menu_availabilities.product_id', 'menu_availabilities.category_id', 'menu_availabilities.windows', 'markets.timezone'])
      .execute()
    const byPlace = new Map<number, { timeZone: string, windows: AvailabilityScheduleRow[] }>()
    for (const row of rows) {
      const id = Number(row.business_id)
      const group = byPlace.get(id) ?? { timeZone: marketTimezone(row.timezone), windows: [] as AvailabilityScheduleRow[] }
      group.windows.push({
        productId: row.product_id == null ? null : Number(row.product_id),
        categoryId: row.category_id == null ? null : Number(row.category_id),
        windows: row.windows,
      })
      byPlace.set(id, group)
    }
    for (const [id, group] of byPlace)
      indexes.set(id, evaluateCatalogAvailability(group.windows, localTime(now, group.timeZone)))
  }
  return indexes
}
