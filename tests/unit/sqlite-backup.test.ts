import { describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '@stacksjs/config'
import { notifyOperations } from '../../app/Actions/Notify/dispatch'
import { maintainSqliteDatabase } from '../../app/Jobs/MaintainSqliteDatabase'
import { refreshDatabase } from '../support/database'

/**
 * The nightly backup: a failure is retried, then someone is told, and the run
 * fails rather than passing with a log line nobody reads.
 */
const database = refreshDatabase({ auth: true })

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'tipami-backup-test-'))
}

function admin(email: string, role = 'admin'): void {
  const [userId] = database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Operator', email, password: 'x' }])
  const existing = database.connection().query<{ id: number }, [string]>("SELECT id FROM roles WHERE name = ? AND guard_name = 'web'").get(role)
  const roleId = existing?.id ?? database.seed('roles', [{ name: role, guard_name: 'web', description: '' }])[0]
  database.seed('user_roles', [{ user_id: userId, role_id: roleId }])
}

describe('nightly SQLite backup', () => {
  test('writes a copy of the database', async () => {
    const dir = scratch()
    const alert = mock(notifyOperations)
    try {
      const result = await maintainSqliteDatabase({ backupDir: dir, retryDelaysMs: [], alert })

      expect(result.backupPath).toStartWith(join(dir, 'tipami-'))
      expect(statSync(result.backupPath!).size).toBeGreaterThan(0)
      expect(alert).not.toHaveBeenCalled()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('keeps as many copies as the project configures', async () => {
    const previous = config.database.backups
    try {
      for (const retain of [1, 3]) {
        config.database.backups = { ...previous, retain }
        const dir = scratch()
        try {
          for (const day of [1, 2, 3, 4]) {
            const old = join(dir, `tipami-2026-10-0${day}.sqlite`)
            writeFileSync(old, 'old')
            utimesSync(old, new Date(`2026-10-0${day}`), new Date(`2026-10-0${day}`))
          }
          const { backupPath } = await maintainSqliteDatabase({ backupDir: dir, retryDelaysMs: [], alert: mock(notifyOperations) })

          const kept = readdirSync(dir).filter(name => name.endsWith('.sqlite')).map(name => join(dir, name))
          expect(kept).toHaveLength(retain)
          expect(kept).toContain(backupPath!)
        }
        finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }
    }
    finally {
      config.database.backups = previous
    }
  })

  test('a backup that keeps failing alerts operations once and fails the run', async () => {
    const dir = scratch()
    // A directory that cannot be made: its parent is a file.
    writeFileSync(join(dir, 'not-a-directory'), '')
    const backupDir = join(dir, 'not-a-directory', 'backups')
    const alert = mock(async (_alert: Parameters<typeof notifyOperations>[0]) => ({ recipients: 1, sent: 1 }))
    try {
      await expect(maintainSqliteDatabase({ backupDir, retryDelaysMs: [1, 1], alert, now: new Date('2026-12-20T03:30:00Z') }))
        .rejects.toThrow()

      expect(alert).toHaveBeenCalledTimes(1)
      expect(alert.mock.calls[0]![0]).toMatchObject({
        subject: 'The nightly database backup failed',
        idempotencyKey: 'sqlite-backup-failed-2026-12-20',
      })
      expect(alert.mock.calls[0]![0].text).toContain('failed 3 times')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a failure that clears on retry is not an alert', async () => {
    const dir = scratch()
    const blocker = join(dir, 'backups')
    writeFileSync(blocker, '')
    const alert = mock(notifyOperations)
    try {
      const run = maintainSqliteDatabase({ backupDir: blocker, retryDelaysMs: [50], alert })
      // The disk is fixed while the job waits to try again.
      await Bun.sleep(10)
      rmSync(blocker)

      expect((await run).backupPath).toStartWith(join(blocker, 'tipami-'))
      expect(alert).not.toHaveBeenCalled()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('operations alerts', () => {
  test('email every administrator with a real address, and nobody else', async () => {
    admin('ops-one@tipami-ops.example.com')
    admin('ops-demo@tipami.test')
    admin('courier@tipami-ops.example.com', 'courier')
    const send = mock(async (_message: { to: string }) => ({ success: true }))

    const result = await notifyOperations({ subject: 'Backup failed', text: 'Look at the disk.', idempotencyKey: 'backup-test' }, send)

    expect(result).toEqual({ recipients: 1, sent: 1 })
    expect(send.mock.calls.map(([message]) => message)).toEqual([expect.objectContaining({
      to: 'ops-one@tipami-ops.example.com',
      subject: '[Tipami operations] Backup failed',
      idempotencyKey: 'backup-test-ops-one@tipami-ops.example.com',
    })])
  })
})
