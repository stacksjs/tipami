import process from 'node:process'
import { schedule } from '@stacksjs/scheduler'

/**
 * **Scheduler**
 *
 * Define your scheduled tasks here. Jobs, actions, and shell commands
 * can all be scheduled with a fluent, expressive API.
 *
 * @see https://docs.stacksjs.com/scheduling
 */
export default function (): void {
  // The job clocks each farm in its own market and opens packing at 05:00.
  schedule
    .job('RollCsaBoxes')
    .hourly()
    .setTimeZone('UTC')

  // Alert kitchens when a new order has waited more than 4 minutes unacknowledged.
  schedule
    .job('EscalateUnacknowledgedOrders')
    .everyTwoMinutes()
    .setTimeZone('UTC')

  schedule
    .job('ReconcileCourierTransfers')
    .everyMinute()
    .setTimeZone('UTC')

  // Republish daily recurring Rescue Bags and close expired pickup windows.
  schedule
    .job('PublishRecurringSurplusBags')
    .everyThirtyMinutes()
    .setTimeZone('UTC')

  // Expire stale waitlist notifications, abandoned group orders, and lapsed passes.
  schedule
    .job('RunMarketplaceHousekeeping')
    .everyFiveMinutes()
    .setTimeZone('UTC')

  // Run SQLite query planner optimization and passive WAL checkpoint nightly.
  schedule
    .job('MaintainSqliteDatabase')
    .dailyAt('03:30')
    .setTimeZone('UTC')
}

function shutdownScheduler(): void {
  schedule.gracefulShutdown().then(() => process.exit(0))
}

process.on('SIGINT', shutdownScheduler)
process.on('SIGTERM', shutdownScheduler)
