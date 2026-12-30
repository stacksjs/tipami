import { executeSql, sql } from '@stacksjs/database/runtime'

export function usersWithEmail(email: string) {
  return executeSql<{ id: number }>(sql`SELECT id FROM users WHERE LOWER(email) = ${email} LIMIT 1`)
}
