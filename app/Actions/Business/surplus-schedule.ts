import { parsePickupMinutes, pickupWindowPassed } from '@stacksjs/commerce/surplus'
import { zonedTimeToUtc } from '@stacksjs/datetime'
import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { republishBag, savedBagRows, scheduledBags } from '../../Queries/Business/surplus-schedule'
import { getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { orderInstant } from '../Order/arrival-window'
import { marketTimezone } from './business-hours'
import { localTime } from './hours'

export { parsePickupMinutes }

export function isPublicSurplusBag(row: Record<string, unknown>, now: Date, autoExpirePastWindow: boolean): boolean {
  return parseBusinessFeatures(row.features_json).rescueBagsEnabled && surplusScheduleFor(row, now, autoExpirePastWindow).availableForPickup
}

export function parseRecurringDays(raw: unknown): number[] {
  if (Array.isArray(raw))
    return [...new Set(raw.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        return parseRecurringDays(parsed)
    }
    catch {}
  }
  return []
}

/**
 * Whether a rescue-bag hold's pickup window is over, in its market's time.
 *
 * A hold is a promise to keep a bag until the window closes; after that it
 * holds nothing and stops counting against the buyer. A hold from before the
 * pickup date was recorded is over a day after it was made.
 */
export function holdWindowPassed(row: { pickup_date?: unknown, pickup_end?: unknown, timezone?: unknown, created_at?: unknown }, now: Date): boolean {
  const date = typeof row.pickup_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.pickup_date) ? row.pickup_date : null
  if (!date) {
    const made = parseSqlDateTime(row.created_at)
    return made === null || now.getTime() - made.getTime() >= 24 * 60 * 60 * 1000
  }
  return pickupWindowPassed(date, String(row.pickup_end ?? ''), marketTimezone(row.timezone), now)
}

export function surplusScheduleFor(row: Record<string, unknown>, now: Date, autoExpirePastWindow: boolean) {
  const timezone = marketTimezone(row.timezone)
  const local = localTime(now, timezone)
  const recurring = Number(row.is_recurring) === 1
  const days = parseRecurringDays(row.recurring_days)
  const endMinute = parsePickupMinutes(String(row.pickup_end ?? ''))
  // For legacy one-time stock, reservations update the row but never change its original pickup date.
  const legacyDate = recurring ? row.updated_at ?? row.created_at : row.created_at ?? row.updated_at
  const latestLegacyChange = Number(row.is_active) === 1 ? orderInstant(legacyDate) : null
  const publishedOn = typeof row.published_on === 'string' ? row.published_on
    : latestLegacyChange === null ? null : localTime(new Date(latestLegacyChange), timezone).date
  const runsToday = days.length === 0 || days.includes(local.dayOfWeek)
  const beforeClose = endMinute !== null && local.minuteOfDay < endMinute
  const publishedToday = publishedOn === local.date

  return {
    date: local.date,
    publishedOn,
    runsToday,
    beforeClose,
    oneTimeExpired: autoExpirePastWindow && (!publishedOn || publishedOn < local.date || (publishedToday && !beforeClose)),
    availableForPickup: recurring ? runsToday && beforeClose && publishedToday : !autoExpirePastWindow || (beforeClose && publishedToday),
  }
}

/** Publish each recurring bag once per scheduled market day and close expired stock. */
export async function syncRecurringSurplusBags(now = new Date()): Promise<{ republished: number, expired: number }> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return { republished: 0, expired: 0 }

  return await db.transaction(async () => {
    const rows = await scheduledBags()

    let republished = 0
    let expired = 0
    const updatedAt = now.toISOString()
    for (const row of rows) {
      const { date, publishedOn, runsToday, beforeClose, oneTimeExpired } = surplusScheduleFor(row, now, config.surplus.autoExpirePastWindow)
      const recurring = Number(row.is_recurring) === 1
      const active = Number(row.is_active) === 1
      const canPublish = runsToday && beforeClose && parseBusinessFeatures(row.features_json).rescueBagsEnabled
      if (recurring && canPublish && (!publishedOn || publishedOn < date)) {
        await republishBag(Number(row.id), date, updatedAt)
        republished += 1
      }
      else if (active && (recurring ? !canPublish || publishedOn !== date : oneTimeExpired)) {
        await db.updateTable('surplus_bags').set({ is_active: 0, published_on: publishedOn, updated_at: updatedAt })
          .where('id', '=', Number(row.id)).execute()
        expired += 1
      }
      else if (recurring && !row.published_on && publishedOn) {
        await db.updateTable('surplus_bags').set({ published_on: publishedOn }).where('id', '=', Number(row.id)).execute()
      }
    }

    return { republished, expired }
  }, sqliteWriteOptions())
}

export interface SurplusDrop { bagId: number, title: string, at: Date, placeSlug: string, placeName: string }

/** Rescue bags on offer right now at places this person saved, newest first. */
export async function surplusDropsFor(userId: number, limit: number, now = new Date()): Promise<SurplusDrop[]> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return []
  const bags = await savedBagRows(userId)

  return bags.flatMap((bag) => {
    if (!isPublicSurplusBag(bag, now, config.surplus.autoExpirePastWindow))
      return []
    const created = parseSqlDateTime(bag.created_at) ?? now
    const timezone = marketTimezone(bag.timezone)
    const published = Number(bag.is_recurring) === 1
      ? zonedTimeToUtc(localTime(now, timezone).date, timezone)
      : created
    return [{ bagId: Number(bag.id), title: String(bag.title ?? ''), at: published > created ? published : created, placeSlug: String(bag.slug), placeName: String(bag.name) }]
  }).sort((one, other) => other.at.getTime() - one.at.getTime()).slice(0, limit)
}
