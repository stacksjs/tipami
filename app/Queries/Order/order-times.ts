import { sql } from '@stacksjs/database/runtime'

/** `kitchenPrepMinutes` over a joined `businesses` row. */
export const kitchenPrepMinutesSql = sql`
  MIN(600, MAX(0, MIN(600, COALESCE(businesses.prep_time_minutes, 20))) + MAX(0, COALESCE(businesses.busy_prep_bump_minutes, 0)))
`
