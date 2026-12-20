import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { db } from '@stacksjs/database/runtime'
import { Job } from '@stacksjs/queue'
import { log } from '@stacksjs/logging'
import { notifyOperations } from '../Actions/Notify/dispatch'

const MAX_BACKUPS_TO_KEEP = 7

/** Waits between backup attempts: a lock or a full disk can clear in minutes. */
export const BACKUP_RETRY_DELAYS_MS = [60_000, 300_000]

/**
 * Nightly SQLite maintenance: runs PRAGMA optimize, triggers a passive WAL
 * checkpoint, and creates a hot `VACUUM INTO` snapshot when a backup directory
 * is configured via `SQLITE_BACKUP_DIR`.
 *
 * Optimizing and checkpointing are housekeeping: a failure is logged and the
 * night goes on. A backup that fails is not: it throws, so the run is
 * recorded as failed.
 */
export async function runSqliteMaintenance(backupDir = process.env.SQLITE_BACKUP_DIR?.trim()): Promise<{ optimized: boolean, checkpointed: boolean, backupPath: string | null }> {
  let optimized = false
  let checkpointed = false
  let backupPath: string | null = null

  try {
    await db.unsafe('PRAGMA optimize').execute()
    optimized = true
  }
  catch (error) {
    log.warn('SQLite PRAGMA optimize failed', { error })
  }

  try {
    await db.unsafe('PRAGMA wal_checkpoint(PASSIVE)').execute()
    checkpointed = true
  }
  catch (error) {
    log.warn('SQLite WAL checkpoint failed', { error })
  }

  if (backupDir)
    backupPath = await backUp(backupDir)

  return { optimized, checkpointed, backupPath }
}

async function backUp(backupDir: string): Promise<string> {
  mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(backupDir, `tipami-${stamp}.sqlite`)
  if (!existsSync(target)) {
    const escaped = target.replace(/'/g, "''")
    await db.unsafe(`VACUUM INTO '${escaped}'`).execute()
  }
  if (!existsSync(target) || statSync(target).size === 0)
    throw new Error(`The backup ${target} was not written.`)

  // Only after a good copy exists is an old one let go.
  const files = readdirSync(backupDir)
    .filter(name => name.startsWith('tipami-') && name.endsWith('.sqlite'))
    .map(name => ({ name, path: join(backupDir, name), mtime: statSync(join(backupDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  for (const stale of files.slice(MAX_BACKUPS_TO_KEEP)) {
    try {
      unlinkSync(stale.path)
    }
    catch {}
  }
  return target
}

/**
 * The nightly run, with its retries and its alarm.
 *
 * The scheduler runs this job in its own process (`schedule.job` without a
 * queue), where a job's `tries` and `backoff` are not applied, so the retries
 * are here: the maintenance is tried again after each of `retryDelaysMs`. If
 * the last attempt fails too, the operations team is told and the error is
 * thrown, so the scheduler records the run as failed.
 */
export async function maintainSqliteDatabase(options: {
  backupDir?: string
  retryDelaysMs?: number[]
  alert?: typeof notifyOperations
  now?: Date
} = {}): Promise<Awaited<ReturnType<typeof runSqliteMaintenance>>> {
  const delays = options.retryDelaysMs ?? BACKUP_RETRY_DELAYS_MS
  const backupDir = 'backupDir' in options ? options.backupDir : process.env.SQLITE_BACKUP_DIR?.trim()
  let failure: unknown
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0)
      await Bun.sleep(delays[attempt - 1]!)
    try {
      return await runSqliteMaintenance(backupDir)
    }
    catch (error) {
      failure = error
      log.error('SQLite hot backup failed', { backupDir, attempt: attempt + 1, of: delays.length + 1, error })
    }
  }

  const night = (options.now ?? new Date()).toISOString().slice(0, 10)
  const reason = failure instanceof Error ? failure.message : String(failure)
  await (options.alert ?? notifyOperations)({
    subject: 'The nightly database backup failed',
    text: `The SQLite backup into ${backupDir} failed ${delays.length + 1} times on ${night}.\n\nLast error: ${reason}\n\nNo new backup exists for tonight. Check the disk and the backup directory on the server.`,
    idempotencyKey: `sqlite-backup-failed-${night}`,
  })
  throw failure instanceof Error ? failure : new Error(reason)
}

export default new Job({
  name: 'MaintainSqliteDatabase',
  description: 'Runs nightly SQLite PRAGMA optimize, WAL checkpoint, and optional hot backup; alerts operations when the backup fails.',
  queue: 'default',
  // Retried inside: see maintainSqliteDatabase.
  tries: 1,
  handle: async () => {
    await maintainSqliteDatabase()
  },
})
