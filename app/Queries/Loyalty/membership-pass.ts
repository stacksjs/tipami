import { executeSql, sql } from '@stacksjs/database/runtime'

export function overdueSubscriptions(cutoff: string) {
  return executeSql<{ id: number, subscriptionId: string }>(sql`
    SELECT id, stripe_subscription_id AS subscriptionId FROM membership_passes
    WHERE status = 'active' AND stripe_subscription_id IS NOT NULL
      AND (current_period_end IS NULL OR julianday(current_period_end) IS NULL OR julianday(current_period_end) < julianday(${cutoff}))
    ORDER BY julianday(updated_at) LIMIT 20
  `)
}
