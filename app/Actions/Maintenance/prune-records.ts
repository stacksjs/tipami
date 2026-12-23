import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'

/** Long past any retry, return from a payment page or question to support. */
export const RECORD_RETENTION_DAYS = 90
/** Rows per table and transaction, so a backlog never holds the write lock for long. */
const BATCH = 2000

/**
 * Records that only matter while something can still be retried: logged
 * errors, the keys that keep one checkout from becoming two orders, and the
 * attempts behind them. The orders themselves are never touched. An attempt
 * that is still open, whatever its age, stays for the code that settles it.
 */
const TABLES: Record<string, string> = {
  errors: '',
  order_idempotency: '',
  checkout_attempts: `AND status IN ('placed', 'failed')`,
}

/** Delete records older than `days`. How many of each table went. */
export async function pruneOldRecords(now = new Date(), days = RECORD_RETENTION_DAYS): Promise<Record<string, number>> {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString()
  const pruned: Record<string, number> = {}
  for (const [table, extra] of Object.entries(TABLES)) {
    for (let deleted = BATCH; deleted === BATCH;) {
      const rows = await db.transaction(() => db.unsafe(
        `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE julianday(created_at) < julianday(?) ${extra} LIMIT ${BATCH}) RETURNING id`,
        [cutoff],
      ).execute(), sqliteWriteOptions()) as unknown as unknown[]
      deleted = rows.length
      if (deleted > 0)
        pruned[table] = (pruned[table] ?? 0) + deleted
    }
  }
  return pruned
}
