import type { OffsiteDiskLike } from '@stacksjs/buddy/database-backup'
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decryptFile, generateBackupKey, parseBackupKey } from '@stacksjs/buddy/backup-encryption'
import { downloadOffsiteBackup, restoreSqlite } from '@stacksjs/buddy/database-backup'
import { tsCloud } from '../../config/cloud'
import { copyBackupOffsite } from '../../app/Actions/Backup/offsite'
import { notifyOperations } from '../../app/Actions/Notify/dispatch'
import { maintainSqliteDatabase } from '../../app/Jobs/MaintainSqliteDatabase'
import { refreshDatabase } from '../support/database'

/** The copy that leaves the server: encrypted, limited in number, and above all restorable. */

const database = refreshDatabase()
const destination = { kind: 's3', target: 'bucket', prefix: 'tipami' } as const
const key = parseBackupKey(generateBackupKey())
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tipami-offsite-test-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** A bucket in memory. */
function bucket() {
  const objects = new Map<string, Uint8Array>()
  const disk: OffsiteDiskLike = {
    async* list(prefix) {
      for (const [path, bytes] of objects) {
        if (path.startsWith(prefix))
          yield { path, type: 'file', size: bytes.length }
      }
    },
    putStream: async (path, stream) => { objects.set(path, new Uint8Array(await new Response(stream).arrayBuffer())) },
    getStream: async path => new Response(objects.get(path)! as Uint8Array<ArrayBuffer>).body!,
    fileExists: async path => objects.has(path),
    fileSize: async path => objects.get(path)!.length,
    deleteFile: async path => objects.delete(path),
  }
  return { objects, disk }
}

/** A real nightly snapshot of a database with one person in it. */
async function snapshot(): Promise<string> {
  database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Restorable Person', email: 'restore@example.invalid', password: 'x' }])
  const { backupPath } = await maintainSqliteDatabase({ backupDir: join(dir, 'local'), retryDelaysMs: [], offsite: null })
  return backupPath!
}

describe('the offsite copy', () => {
  test('restores the database and the uploads, and is unreadable without the key', async () => {
    const uploads = join(dir, 'uploads')
    mkdirSync(join(uploads, 'storage/app/orders'), { recursive: true })
    mkdirSync(join(uploads, 'tiles'))
    writeFileSync(join(uploads, 'storage/app/orders/door.jpg'), 'a photograph of a door')
    writeFileSync(join(uploads, 'tiles/1.pbf'), 'cached tile')
    const { objects, disk } = bucket()

    const copied = await copyBackupOffsite({ snapshot: await snapshot(), destination, key, uploadsDir: uploads, disk })
    expect(copied.database).toStartWith('s3://bucket/tipami/nightly/')
    expect([...objects.keys()].every(path => /\.enc(?:\.json)?$/.test(path))).toBe(true)
    for (const bytes of objects.values())
      expect(Buffer.from(bytes).includes('Restorable Person')).toBe(false)

    // The same steps `buddy db:restore --from .../latest` takes.
    const staged = await downloadOffsiteBackup('s3://bucket/tipami/nightly/latest', { disk, requireManifest: true })
    const restored = join(dir, 'restored.sqlite')
    await restoreSqlite(staged.file, restored, Date.now(), key)
    const copy = new Database(restored, { readonly: true })
    expect(copy.query('SELECT name FROM users WHERE email = ?').get('restore@example.invalid')).toEqual({ name: 'Restorable Person' })
    expect(copy.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    copy.close()
    staged.cleanup()

    const sealed = join(dir, 'uploads.tar.gz.enc')
    await Bun.write(sealed, objects.get([...objects.keys()].find(path => path.includes('/uploads/'))!)!)
    await decryptFile(sealed, join(dir, 'uploads.tar.gz'), key)
    mkdirSync(join(dir, 'out'))
    expect(Bun.spawnSync(['tar', '-xzf', join(dir, 'uploads.tar.gz'), '-C', join(dir, 'out')]).exitCode).toBe(0)
    expect(await Bun.file(join(dir, 'out/storage/app/orders/door.jpg')).text()).toBe('a photograph of a door')
    expect(existsSync(join(dir, 'out/tiles'))).toBe(false)
  })

  test('is not made without a key', async () => {
    const { objects, disk } = bucket()
    await expect(copyBackupOffsite({ snapshot: await snapshot(), destination, key: null, disk })).rejects.toThrow('DB_BACKUP_KEY')
    expect(objects.size).toBe(0)
  })

  test('keeps a week and leaves everything else in the bucket alone', async () => {
    const uploads = join(dir, 'uploads')
    mkdirSync(uploads)
    const { objects, disk } = bucket()
    objects.set('tipami/uploads/somebody-elses.txt', new Uint8Array([1]))
    const local = await snapshot()
    for (let day = 1; day <= 9; day++)
      await copyBackupOffsite({ snapshot: local, now: new Date(Date.UTC(2026, 11, day, 3, 30)), destination, key, uploadsDir: uploads, disk })
    const names = [...objects.keys()].sort()
    expect(names.filter(name => name.endsWith('.sqlite.enc'))).toHaveLength(7)
    expect(names.filter(name => name.endsWith('.tar.gz.enc'))).toHaveLength(7)
    expect(names.some(name => name.includes('2026-12-02'))).toBe(false)
    expect(names.some(name => name.includes('2026-12-09'))).toBe(true)
    expect(objects.has('tipami/uploads/somebody-elses.txt')).toBe(true)
  })
})

describe('the nightly run', () => {
  test('keeps the local copy private and says when the offsite one fails', async () => {
    const alert = mock(async (_alert: Parameters<typeof notifyOperations>[0]) => ({ recipients: 1, sent: 1 }))
    const offsite = mock(async () => { throw new Error('The bucket is gone') })
    await expect(maintainSqliteDatabase({ backupDir: dir, retryDelaysMs: [1], alert, offsite, now: new Date('2026-12-20T03:30:00Z') })).rejects.toThrow('The bucket is gone')
    expect(offsite).toHaveBeenCalledTimes(2)
    expect(alert.mock.calls.map(([sent]) => sent.idempotencyKey)).toEqual(['offsite-backup-failed-2026-12-20'])
    // One local copy, not one per offsite attempt.
    const files = readdirSync(dir)
    expect(files).toHaveLength(1)
    expect(statSync(join(dir, files[0]!)).mode & 0o777).toBe(0o600)
  })
})

describe('a release', () => {
  test('copies the database before it migrates, without a tool that may be missing', () => {
    const steps = (tsCloud.sites!.main as { preStart: string[] }).preStart
    const backup = steps.findIndex(step => step.includes('db:backup --before-migrations'))
    expect(backup).toBeGreaterThan(-1)
    expect(backup).toBeLessThan(steps.findIndex(step => step.includes(' migrate ')))
    expect(steps.join('\n')).not.toContain('sqlite3 ')
  })
})
