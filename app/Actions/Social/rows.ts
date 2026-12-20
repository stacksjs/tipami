import { db } from '@stacksjs/database/runtime'

/** Run a raw read and hand back its rows as plain records. */
export async function rows(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe(sql, params).execute() as unknown as Array<Record<string, unknown>>
}
