import type { BackupKey } from '@stacksjs/buddy/backup-encryption'
import type { BackupDestination, OffsiteDiskLike } from '@stacksjs/buddy/database-backup'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { encryptFile, resolveBackupKey } from '@stacksjs/buddy/backup-encryption'
import { buildBackupManifest, countSqliteRows, writeBackupManifest } from '@stacksjs/buddy/backup-manifest'
import { backupFileName, backupObjectKey, offsiteDisk, pruneOffsiteBackups, resolveBackupDestination, uploadOffsite } from '@stacksjs/buddy/database-backup'

/**
 * The nightly copy that leaves the server: the database and the uploaded
 * photographs, encrypted, in the bucket `DB_BACKUP_DESTINATION` names.
 *
 * The local copies are on the disk the database is on, so they help with a bad
 * migration and not with a lost server. The database copy is named and
 * described the way `buddy db:restore --from` reads it, under `nightly/`, away
 * from the copies releases make. docs/reference/backups.md has the restore.
 */

const COPIES_TO_KEEP = 7
const UPLOADS_ARCHIVE = /^uploads-[\dT-]+\.tar\.gz\.enc$/

export interface OffsiteBackup {
  database: string
  /** Null when the server has no uploads directory. */
  uploads: string | null
}

/** Where offsite copies go, or null when none are configured. */
export function offsiteBackupDestination(): BackupDestination | null {
  return resolveBackupDestination(config.database)
}

function within(destination: BackupDestination, folder: string): BackupDestination {
  return { ...destination, prefix: [destination.prefix, folder].filter(Boolean).join('/') }
}

export async function copyBackupOffsite(options: {
  snapshot: string
  now?: Date
  destination?: BackupDestination
  key?: BackupKey | null
  uploadsDir?: string
  disk?: OffsiteDiskLike
}): Promise<OffsiteBackup> {
  const destination = options.destination ?? offsiteBackupDestination()
  if (!destination)
    throw new Error('No offsite backup destination is configured.')
  const key = options.key === undefined ? resolveBackupKey(config.database) : options.key
  if (!key)
    throw new Error('DB_BACKUP_KEY is not set. A backup leaves the server encrypted or not at all.')

  const now = options.now ?? new Date()
  const uploadsDir = options.uploadsDir ?? process.env.STORAGE_ROOT?.trim()
  const disk = options.disk ?? await offsiteDisk(destination)
  const staging = mkdtempSync(join(tmpdir(), 'tipami-offsite-'))
  try {
    const target = { engine: 'sqlite', database: options.snapshot } as const
    const dump = join(staging, backupFileName(target, now, { encrypted: true }))
    const tables = await countSqliteRows(options.snapshot)
    await encryptFile(options.snapshot, dump, key)
    const manifest = await writeBackupManifest(dump, await buildBackupManifest({ dump, target, createdAt: now, key, tables }))

    const nightly = within(destination, 'nightly')
    const database = await uploadOffsite(nightly, dump, basename(dump), { disk })
    await uploadOffsite(nightly, manifest, basename(manifest), { disk })
    await pruneOffsiteBackups(nightly, COPIES_TO_KEEP, { disk })

    const uploads = uploadsDir && existsSync(uploadsDir)
      ? await copyUploads(uploadsDir, within(destination, 'uploads'), key, now, staging, disk)
      : null
    return { database, uploads }
  }
  finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

async function copyUploads(directory: string, destination: BackupDestination, key: BackupKey, now: Date, staging: string, disk: OffsiteDiskLike): Promise<string> {
  const archive = join(staging, `uploads-${now.toISOString().slice(0, 19).replace(/:/g, '-')}.tar.gz`)
  // The map tiles beside the uploads are a cache of files anyone can fetch again.
  const tar = Bun.spawn(['tar', '-czf', archive, '--exclude', './tiles', '-C', directory, '.'], { stdout: 'ignore', stderr: 'pipe' })
  const [code, stderr] = await Promise.all([tar.exited, new Response(tar.stderr).text()])
  // GNU tar answers 1 for a file that changed while it was read. The archive is still whole.
  if (code !== 0 && !(code === 1 && /file changed as we read it|file removed before we read it/i.test(stderr)))
    throw new Error(`The uploads could not be archived (tar exited ${code}): ${stderr.trim().slice(0, 500)}`)

  const sealed = `${archive}.enc`
  await encryptFile(archive, sealed, key)
  const uri = await uploadOffsite(destination, sealed, basename(sealed), { disk, what: 'the uploads archive' })
  await pruneUploads(destination, disk)
  return uri
}

async function pruneUploads(destination: BackupDestination, disk: OffsiteDiskLike): Promise<void> {
  const archives: string[] = []
  for await (const entry of disk.list(destination.prefix, { deep: false })) {
    const name = basename(entry.path)
    if (entry.type !== 'directory' && UPLOADS_ARCHIVE.test(name))
      archives.push(name)
  }
  // The names sort by date.
  for (const name of archives.sort().slice(0, -COPIES_TO_KEEP))
    await (disk.deleteFile ?? disk.delete)?.call(disk, backupObjectKey(destination, name))
}
