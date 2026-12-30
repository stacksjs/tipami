import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { log } from '@stacksjs/logging'
import { clearBatch, retentionRules } from '../../Queries/Account/retention'
import { KITCHEN_ACTIVE_STATUSES } from '../Order/merchant-delivery'

/** Anything shorter would take details away while a refund or a complaint can still be open. */
export const SHORTEST_RETENTION_DAYS = 30
/** Rows per rule and run. A backlog is worked off over several nights. */
const BATCH = 2000

/** The configured period, or null while it is off or too short to be safe. */
export function personalDataRetentionDays(configured: unknown = env.TIPAMI_PERSONAL_DATA_RETENTION_DAYS): number | null {
  const days = Number(configured || 0)
  if (!days)
    return null
  if (!Number.isInteger(days) || days < SHORTEST_RETENTION_DAYS) {
    log.warn(`TIPAMI_PERSONAL_DATA_RETENTION_DAYS must be a whole number of at least ${SHORTEST_RETENTION_DAYS}. Nothing is cleared.`, { configured })
    return null
  }
  return days
}

/** Clear personal details older than `days`. How many rows of each table changed; empty while off. */
export async function clearOldPersonalData(days = personalDataRetentionDays(), now = new Date()): Promise<Record<string, number>> {
  if (!days)
    return {}
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString()
  const cleared: Record<string, number> = {}
  for (const [table, rule] of Object.entries(retentionRules(cutoff, KITCHEN_ACTIVE_STATUSES))) {
    // One transaction each, so a backlog never holds the write lock for long.
    const rows = await db.transaction(() => clearBatch(table, rule, BATCH), sqliteWriteOptions())
    if (rows.length > 0)
      cleared[table] = rows.length
  }
  return cleared
}
