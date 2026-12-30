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
  /*
   * Every task runs `withoutOverlapping(minutes)`: a run that is still going
   * when its next tick comes makes that tick skip rather than start a second
   * copy. Within the scheduler process this is absolute; across processes on
   * the host it is a file lock under storage/framework/locks, and the minutes
   * are how old that file must be before a crashed run's lock is taken over.
   * Each is well past the task's longest expected run and short enough that a
   * crash costs a few ticks, not the default day.
   *
   * The lock is a convenience, not what keeps the work correct: each task
   * claims its rows with a conditional write (an escalation sets
   * kitchen_escalated_at only where it is still null, and pages only when that
   * write changed the row), so even two schedulers would not double the work.
   */
  // The job clocks each farm in its own market and opens packing at 05:00.
  schedule
    .job('RollCsaBoxes')
    .hourly()
    .withoutOverlapping(120)
    .setTimeZone('UTC')

  // Ring a kitchen for each order the moment it is theirs to make: paid, or
  // nothing to pay, and not scheduled for later.
  schedule
    .job('AnnounceKitchenOrders')
    .everyFifteenSeconds()
    .withoutOverlapping(5)
    .setTimeZone('UTC')

  // Alert kitchens when a new order has waited more than 4 minutes unacknowledged.
  schedule
    .job('EscalateUnacknowledgedOrders')
    .everyTwoMinutes()
    .withoutOverlapping(10)
    .setTimeZone('UTC')

  schedule
    .job('ReconcileCourierTransfers')
    .everyMinute()
    .withoutOverlapping(10)
    .setTimeZone('UTC')

  // Republish daily recurring Rescue Bags and close expired pickup windows.
  schedule
    .job('PublishRecurringSurplusBags')
    .everyThirtyMinutes()
    .withoutOverlapping(60)
    .setTimeZone('UTC')

  // Keep SearchHQ place and dish collections synced when SearchHQ is connected.
  schedule
    .job('SyncSearchHqIndex')
    .everyThirtyMinutes()
    .withoutOverlapping(60)
    .setTimeZone('UTC')

  // Expire stale waitlist notifications, abandoned group orders, and lapsed passes.
  schedule
    .job('RunMarketplaceHousekeeping')
    .everyFiveMinutes()
    .withoutOverlapping(15)
    .setTimeZone('UTC')

  // Run SQLite query planner optimization and passive WAL checkpoint nightly.
  schedule
    .job('MaintainSqliteDatabase')
    .dailyAt('03:30')
    .withoutOverlapping(360)
    .setTimeZone('UTC')

  // After the nightly backup, so the last copy still has what goes.
  schedule
    .job('PruneOldRecords')
    .dailyAt('04:15')
    .withoutOverlapping(120)
    .setTimeZone('UTC')

  // After the nightly backup. Does nothing until a retention period is set.
  schedule
    .job('ClearOldPersonalData')
    .dailyAt('04:30')
    .withoutOverlapping(120)
    .setTimeZone('UTC')
}

function shutdownScheduler(): void {
  schedule.gracefulShutdown().then(() => process.exit(0))
}

process.on('SIGINT', shutdownScheduler)
process.on('SIGTERM', shutdownScheduler)
