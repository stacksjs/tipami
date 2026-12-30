import { executeSql, sql } from '@stacksjs/database/runtime'

/** Open attempts must survive until the code that settles them has run. */
export function pruneBatch(table: 'errors' | 'order_idempotency' | 'checkout_attempts', cutoff: string, limit: number) {
  const target = sql.ref(table)
  const settled = table === 'checkout_attempts' ? sql`AND status IN ('placed', 'failed')` : sql``
  return executeSql<{ id: number }>(sql`
    DELETE FROM ${target} WHERE id IN (
      SELECT id FROM ${target} WHERE julianday(created_at) < julianday(${cutoff}) ${settled} LIMIT ${limit}
    ) RETURNING id
  `)
}
