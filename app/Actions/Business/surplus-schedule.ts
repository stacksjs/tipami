import { db, parseSqlDateTime, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { orderInstant } from '../Order/arrival-window'
import { marketTimezone } from './business-hours'
import { localTime } from './hours'

export function parsePickupMinutes(hhmm: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim())
  if (!match)
    return null
  const h = Number(match[1])
  const m = Number(match[2])
  if (h < 0 || h > 23 || m < 0 || m > 59)
    return null
  return h * 60 + m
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
  const local = localTime(now, marketTimezone(row.timezone))
  if (date !== local.date)
    return date < local.date
  const end = parsePickupMinutes(String(row.pickup_end ?? ''))
  return end !== null && local.minuteOfDay >= end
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
    const rows = await db.unsafe(`
      SELECT sb.id, sb.business_id, sb.pickup_end, sb.is_active, sb.is_recurring, sb.recurring_days,
        sb.published_on, sb.created_at, sb.updated_at, b.features_json, m.timezone
      FROM surplus_bags sb
      JOIN businesses b ON b.id = sb.business_id
      LEFT JOIN markets m ON m.id = b.market_id
      WHERE b.deleted_at IS NULL AND (sb.is_active = 1 OR sb.is_recurring = 1)
    `).execute() as unknown as Array<Record<string, unknown>>

    let republished = 0
    let expired = 0
    const updatedAt = now.toISOString()
    for (const row of rows) {
      const { date, publishedOn, runsToday, beforeClose, oneTimeExpired } = surplusScheduleFor(row, now, config.surplus.autoExpirePastWindow)
      const recurring = Number(row.is_recurring) === 1
      const active = Number(row.is_active) === 1
      const canPublish = runsToday && beforeClose && parseBusinessFeatures(row.features_json).rescueBagsEnabled
      if (recurring && canPublish && (!publishedOn || publishedOn < date)) {
        await db.unsafe(
          'UPDATE surplus_bags SET is_active = 1, quantity_remaining = quantity_total, published_on = ?, updated_at = ? WHERE id = ?',
          [date, updatedAt, Number(row.id)],
        ).execute()
        republished += 1
      }
      else if (active && (recurring ? !canPublish || publishedOn !== date : oneTimeExpired)) {
        await db.unsafe(
          'UPDATE surplus_bags SET is_active = 0, published_on = ?, updated_at = ? WHERE id = ?',
          [publishedOn, updatedAt, Number(row.id)],
        ).execute()
        expired += 1
      }
      else if (recurring && !row.published_on && publishedOn) {
        await db.unsafe('UPDATE surplus_bags SET published_on = ? WHERE id = ?', [publishedOn, Number(row.id)]).execute()
      }
    }

    return { republished, expired }
  }, sqliteWriteOptions())
}

/** The moment a recurring bag went on offer: the start of the market day it was published for. */
function marketDayStart(date: string, timezone: string): Date {
  const utc = Date.parse(`${date}T00:00:00Z`)
  const local = localTime(new Date(utc), timezone)
  return new Date(2 * utc - (Date.parse(`${local.date}T00:00:00Z`) + local.minuteOfDay * 60_000))
}

export interface SurplusDrop { bagId: number, title: string, at: Date, placeSlug: string, placeName: string }

/** Rescue bags on offer right now at places this person saved, newest first. */
export async function surplusDropsFor(userId: number, limit: number, now = new Date()): Promise<SurplusDrop[]> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return []
  const bags = await db.unsafe(`
    SELECT DISTINCT sb.id, sb.title, sb.pickup_end, sb.is_active, sb.is_recurring, sb.recurring_days,
      sb.published_on, sb.created_at, sb.updated_at, b.slug, b.name, b.features_json, m.timezone
    FROM customers c
    JOIN favorites f ON f.customer_id = c.id
    JOIN businesses b ON b.id = f.business_id AND b.deleted_at IS NULL
    JOIN surplus_bags sb ON sb.business_id = b.id AND sb.is_active = 1 AND sb.quantity_remaining > 0
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE c.user_id = ?
  `, [userId]).execute() as unknown as Array<Record<string, unknown>>

  return bags.flatMap((bag) => {
    const schedule = surplusScheduleFor(bag, now, config.surplus.autoExpirePastWindow)
    if (!schedule.availableForPickup || !parseBusinessFeatures(bag.features_json).rescueBagsEnabled)
      return []
    const created = parseSqlDateTime(bag.created_at) ?? now
    const published = Number(bag.is_recurring) === 1 && schedule.publishedOn
      ? marketDayStart(schedule.publishedOn, marketTimezone(bag.timezone))
      : created
    return [{ bagId: Number(bag.id), title: String(bag.title ?? ''), at: published > created ? published : created, placeSlug: String(bag.slug), placeName: String(bag.name) }]
  }).sort((one, other) => other.at.getTime() - one.at.getTime()).slice(0, limit)
}
