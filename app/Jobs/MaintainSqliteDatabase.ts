import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { db } from '@stacksjs/database/runtime'
import { Job } from '@stacksjs/queue'
import { log } from '@stacksjs/logging'

const MAX_BACKUPS_TO_KEEP = 7

/**
 * Nightly SQLite maintenance: runs PRAGMA optimize, triggers a passive WAL
 * checkpoint, and creates a hot `VACUUM INTO` snapshot when a backup directory
 * is configured via `SQLITE_BACKUP_DIR`.
 */
export async function runSqliteMaintenance(): Promise<{ optimized: boolean, checkpointed: boolean, backupPath: string | null }> {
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

  const backupDir = process.env.SQLITE_BACKUP_DIR?.trim()
  if (backupDir) {
    try {
      mkdirSync(backupDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const target = join(backupDir, `tipami-${stamp}.sqlite`)
      if (!existsSync(target)) {
        const escaped = target.replace(/'/g, "''")
        await db.unsafe(`VACUUM INTO '${escaped}'`).execute()
        backupPath = target
      }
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
    }
    catch (error) {
      log.error('SQLite hot backup failed', { backupDir, error })
    }
  }

  return { optimized, checkpointed, backupPath }
}

export default new Job({
  name: 'MaintainSqliteDatabase',
  description: 'Runs nightly SQLite PRAGMA optimize, WAL checkpoint, and optional hot backup.',
  queue: 'default',
  tries: 1,
  handle: async () => {
    await runSqliteMaintenance()
  },
})
