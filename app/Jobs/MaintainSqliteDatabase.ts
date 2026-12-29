import type { OffsiteBackup } from '../Actions/Backup/offsite'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import { Job } from '@stacksjs/queue'
import { log } from '@stacksjs/logging'
import { copyBackupOffsite, offsiteBackupDestination } from '../Actions/Backup/offsite'
import { notifyOperations } from '../Actions/Notify/dispatch'

/** Nightly copies to keep: `backups.retain` in config/database.ts, never fewer than one. */
function backupsToKeep(): number {
  return Math.max(1, config.database.backups?.retain ?? 2)
}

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
  // It holds every customer's address; SQLite creates it readable by anyone.
  chmodSync(target, 0o600)

  // Only after a good copy exists is an old one let go.
  const files = readdirSync(backupDir)
    .filter(name => name.startsWith('tipami-') && name.endsWith('.sqlite'))
    .map(name => ({ name, path: join(backupDir, name), mtime: statSync(join(backupDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  for (const stale of files.slice(backupsToKeep())) {
    try {
      unlinkSync(stale.path)
    }
    catch {}
  }
  return target
}

/** Try `work`, then again after each delay. A last failure is told to operations and thrown. */
async function withRetries<T>(work: () => Promise<T>, options: {
  delays: number[]
  alert: typeof notifyOperations
  night: string
  key: string
  subject: string
  /** What failed and what it leaves undone, around the error. */
  explain: (attempts: number, reason: string) => string
}): Promise<T> {
  let failure: unknown
  for (let attempt = 0; attempt <= options.delays.length; attempt++) {
    if (attempt > 0)
      await Bun.sleep(options.delays[attempt - 1]!)
    try {
      return await work()
    }
    catch (error) {
      failure = error
      log.error(options.subject, { attempt: attempt + 1, of: options.delays.length + 1, error })
    }
  }

  const reason = failure instanceof Error ? failure.message : String(failure)
  await options.alert({
    subject: options.subject,
    text: options.explain(options.delays.length + 1, reason),
    idempotencyKey: `${options.key}-${options.night}`,
  })
  throw failure instanceof Error ? failure : new Error(reason)
}

/**
 * The nightly run, with its retries and its alarm: a local copy, then, where
 * one is configured, the copy that leaves the server.
 *
 * The scheduler runs this job in its own process (`schedule.job` without a
 * queue), where a job's `tries` and `backoff` are not applied, so the retries
 * are here. If the last attempt fails too, the operations team is told and the
 * error is thrown, so the scheduler records the run as failed.
 */
export async function maintainSqliteDatabase(options: {
  backupDir?: string
  retryDelaysMs?: number[]
  alert?: typeof notifyOperations
  now?: Date
  /** Sends the local copy off the server. Defaults to the configured destination; null sends nothing. */
  offsite?: ((snapshot: string) => Promise<OffsiteBackup>) | null
} = {}): Promise<Awaited<ReturnType<typeof runSqliteMaintenance>> & { offsite: OffsiteBackup | null }> {
  const delays = options.retryDelaysMs ?? BACKUP_RETRY_DELAYS_MS
  const alert = options.alert ?? notifyOperations
  const backupDir = 'backupDir' in options ? options.backupDir : process.env.SQLITE_BACKUP_DIR?.trim()
  const now = options.now ?? new Date()
  const night = now.toISOString().slice(0, 10)

  const result = await withRetries(() => runSqliteMaintenance(backupDir), {
    delays,
    alert,
    night,
    key: 'sqlite-backup-failed',
    subject: 'The nightly database backup failed',
    explain: (attempts, reason) => `The SQLite backup into ${backupDir} failed ${attempts} times on ${night}.\n\nLast error: ${reason}\n\nNo new backup exists for tonight. Check the disk and the backup directory on the server.`,
  })
  const snapshot = result.backupPath
  if (!snapshot)
    return { ...result, offsite: null }

  const copy = await withRetries(async () => {
    if (options.offsite !== undefined)
      return options.offsite && await options.offsite(snapshot)
    // Inside the retries: a destination that cannot be read is told too.
    if (offsiteBackupDestination())
      return await copyBackupOffsite({ snapshot, now })
    log.warn('Tonight\'s backup is only on this server. Set DB_BACKUP_DESTINATION to keep a copy elsewhere.')
    return null
  }, {
    delays,
    alert,
    night,
    key: 'offsite-backup-failed',
    subject: 'The offsite backup failed',
    explain: (attempts, reason) => `Tonight's backup is on the server (${snapshot}), but copying it off the server failed ${attempts} times on ${night}.\n\nLast error: ${reason}\n\nCheck DB_BACKUP_DESTINATION, DB_BACKUP_KEY and the bucket's credentials.`,
  })
  return { ...result, offsite: copy }
}

export default new Job({
  name: 'MaintainSqliteDatabase',
  description: 'Runs nightly SQLite PRAGMA optimize, WAL checkpoint, and optional hot backup, copied off the server where a destination is set; alerts operations when a backup fails.',
  queue: 'default',
  // Retried inside: see maintainSqliteDatabase.
  tries: 1,
  handle: async () => {
    await maintainSqliteDatabase()
  },
})
