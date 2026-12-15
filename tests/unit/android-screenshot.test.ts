import type { AdbCommandResult, RedactedAdbCommand, ScreenshotFailureDiagnostic } from '../acceptance/android-screenshot'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  captureVerifiedAndroidScreenshot,
  filterScreenshotLogcat,
  parseDeviceDiskSpace,
  parseDeviceFileStat,
  parseDisplaySize,
  parsePngHexHeader,
  redactAdbArgs,
  redactAndroidDiagnosticText,
  verifyPngBytes,
  verifyPngFile,
} from '../acceptance/android-screenshot'

function makeValidPng(width = 720, height = 1600): Uint8Array {
  // Minimal valid PNG header + IHDR + IEND (45 bytes).
  const bytes = new Uint8Array(45)
  bytes.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0)
  const view = new DataView(bytes.buffer)
  view.setUint32(8, 13, false) // IHDR length
  bytes.set([0x49, 0x48, 0x44, 0x52], 12) // "IHDR"
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  bytes.set([8, 6, 0, 0, 0], 24) // 8-bit RGBA
  // IEND chunk at offset 33
  view.setUint32(33, 0, false)
  bytes.set([0x49, 0x45, 0x4E, 0x44], 37)
  return bytes
}

describe('Android screenshot transfer verification and redacted diagnostics (#291)', () => {
  test('redacts sensitive text, tokens, emails, query strings, and host paths with bounded length', () => {
    const artifacts = '/home/runner/work/_temp/tipami-android-offline-catalog-acceptance'
    expect(redactAdbArgs(['shell', 'input', 'text', 'SuperSecret123!'], artifacts)).toEqual(['shell', 'input', 'text', '[redacted]'])
    expect(redactAdbArgs([
      'shell', 'am', 'start', '-d', 'tipami://places/nonna-pia?group=secretcode123#frag',
    ], artifacts)).toEqual([
      'shell', 'am', 'start', '-d', 'tipami://places/nonna-pia?[redacted]',
    ])
    expect(redactAdbArgs(['pull', '/data/local/tmp/tipami-acceptance.png', `${artifacts}/card.png`], artifacts)).toEqual([
      'pull', '/data/local/tmp/tipami-acceptance.png', '<artifacts>/card.png',
    ])

    const redacted = redactAndroidDiagnosticText(
      `Failed for user customer@tipami.test at /Users/dev/secret Bearer eyJabc.def token=abc123 https://tipami.org/payment/native?return=deadbeef#grant ${'x'.repeat(400)}`,
      artifacts,
    )
    expect(redacted).not.toContain('customer@tipami.test')
    expect(redacted).not.toContain('/Users/dev')
    expect(redacted).not.toContain('eyJabc')
    expect(redacted).not.toContain('abc123')
    expect(redacted).not.toContain('deadbeef')
    expect(redacted).not.toContain('#grant')
    expect(redacted).toContain('[email]')
    expect(redacted).toContain('<home>')
    expect(redacted).toContain('https://tipami.org/payment/native?[redacted]')
    expect(redacted.length).toBeLessThanOrEqual(240)
  })

  test('verifies valid PNG bytes and rejects missing, empty, or corrupted files', async () => {
    expect(verifyPngBytes(makeValidPng(720, 1600))).toEqual({
      exists: true,
      sizeBytes: 45,
      validPng: true,
      width: 720,
      height: 1600,
    })
    expect(verifyPngBytes(new Uint8Array(0))).toMatchObject({ validPng: false, reason: 'empty file' })
    expect(verifyPngBytes(new Uint8Array(40).fill(0x41))).toMatchObject({ validPng: false, reason: 'invalid PNG signature' })
    expect(verifyPngBytes(makeValidPng(0, 1600))).toMatchObject({ validPng: false, reason: 'invalid PNG dimensions' })

    const dir = mkdtempSync(join(tmpdir(), 'tipami-png-test-'))
    try {
      expect(await verifyPngFile(join(dir, 'missing.png'))).toMatchObject({ exists: false, validPng: false })
      const validPath = join(dir, 'ok.png')
      writeFileSync(validPath, makeValidPng(360, 800))
      expect(await verifyPngFile(validPath)).toEqual({
        exists: true,
        sizeBytes: 45,
        validPng: true,
        width: 360,
        height: 800,
      })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('parses bounded device file stat, PNG header, disk space, display size, and filtered logcat', () => {
    expect(parseDeviceFileStat('-rw-rw-rw- 1 shell shell 272643 2026-12-14 14:03 /data/local/tmp/tipami-acceptance.png')).toEqual({
      exists: true,
      sizeBytes: 272643,
      permissions: '-rw-rw-rw-',
    })
    expect(parseDeviceFileStat('ls: /data/local/tmp/tipami-acceptance.png: No such file or directory')).toEqual({
      exists: false,
      sizeBytes: null,
      permissions: null,
    })
    expect(parsePngHexHeader(' 89 50 4e 47 0d 0a 1a 0a\n')).toEqual({
      hex: '89504e470d0a1a0a',
      validPngHeader: true,
    })
    expect(parsePngHexHeader(' 00 00 00 00\n')).toEqual({
      hex: '00000000',
      validPngHeader: false,
    })
    expect(parseDeviceDiskSpace(
      'Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block/dm-39 6012340 1234560 4777780 21% /data\n',
    )).toEqual({
      totalKb: 6012340,
      usedKb: 1234560,
      availableKb: 4777780,
      usePercent: 21,
    })
    expect(parseDisplaySize('Physical size: 1080x2400\nOverride size: 720x1600\n')).toBe('Physical size: 1080x2400; Override size: 720x1600')

    const lines = Array.from({ length: 20 }, (_, i) => `12-14 14:03:00.${String(i).padStart(3, '0')} 100 100 E SurfaceFlinger: capture error ${i} for buyer@example.com`).join('\n')
    const filtered = filterScreenshotLogcat(`12-14 14:02:59.000 100 100 I ActivityManager: unrelated\n${lines}`)
    expect(filtered).toHaveLength(12)
    expect(filtered[0]).toContain('capture error 8')
    expect(filtered.every(line => !line.includes('buyer@example.com') && line.includes('[email]'))).toBe(true)
  })

  test('succeeds when screencap and pull produce a verified PNG on the runner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tipami-shot-ok-'))
    const failures: ScreenshotFailureDiagnostic[] = []
    let wroteDiagnostics = false
    try {
      const result = await captureVerifiedAndroidScreenshot({
        name: 'discover-360dp-light-de-no-photo',
        artifactsDirectory: dir,
        recentCommands: [],
        failures,
        writeDiagnostics: async () => { wroteDiagnostics = true },
        runAdb: async (args): Promise<AdbCommandResult> => {
          if (args[0] === 'pull')
            writeFileSync(args[2]!, makeValidPng(720, 1600))
          return { exitCode: 0, signal: null, durationMs: 25, stdout: '', stderr: '' }
        },
      })
      expect(result).toEqual({
        name: 'discover-360dp-light-de-no-photo',
        sizeBytes: 45,
        width: 720,
        height: 1600,
      })
      expect(failures).toHaveLength(0)
      expect(wroteDiagnostics).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('captures bounded redacted diagnostics on silent adb pull exit 1 and preserves earlier failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tipami-shot-fail-'))
    const failures: ScreenshotFailureDiagnostic[] = []
    const recentCommands: RedactedAdbCommand[] = [
      { at: 1700000000000, args: ['shell', 'input', 'text', '[redacted]'], exitCode: 0, durationMs: 12, stdoutBytes: 0, stderrBytes: 0 },
      { at: 1700000000100, args: ['shell', 'screencap', '-p', '/data/local/tmp/tipami-acceptance.png'], exitCode: 0, durationMs: 180, stdoutBytes: 0, stderrBytes: 0 },
    ]
    const written = new Map<string, string>()

    const mockAdb = async (args: string[]): Promise<AdbCommandResult> => {
      if (args[0] === 'shell' && args[1] === 'screencap')
        return { exitCode: 0, signal: null, durationMs: 180, stdout: '', stderr: '' }
      if (args[0] === 'pull')
        return { exitCode: 1, signal: null, durationMs: 42, stdout: '', stderr: '' }
      if (args[0] === 'get-state')
        return { exitCode: 0, signal: null, durationMs: 8, stdout: 'device\n', stderr: '' }
      if (args[0] === 'shell' && args[1] === 'ls')
        return { exitCode: 0, signal: null, durationMs: 10, stdout: '-rw-rw-rw- 1 shell shell 272643 2026-12-14 14:03 /data/local/tmp/tipami-acceptance.png\n', stderr: '' }
      if (args[0] === 'shell' && args[1] === 'od')
        return { exitCode: 0, signal: null, durationMs: 10, stdout: ' 89 50 4e 47 0d 0a 1a 0a\n', stderr: '' }
      if (args[0] === 'shell' && args[1] === 'df')
        return { exitCode: 0, signal: null, durationMs: 10, stdout: 'Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block/dm-39 6012340 1234560 4777780 21% /data\n', stderr: '' }
      if (args[0] === 'shell' && args[1] === 'wm')
        return { exitCode: 0, signal: null, durationMs: 10, stdout: 'Physical size: 1080x2400\nOverride size: 720x1600\n', stderr: '' }
      if (args[0] === 'logcat')
        return { exitCode: 0, signal: null, durationMs: 15, stdout: '12-14 14:03:00.123 100 100 W adbd: sync closed for /home/runner/secret\n', stderr: '' }
      return { exitCode: 0, signal: null, durationMs: 5, stdout: '', stderr: '' }
    }

    try {
      await expect(captureVerifiedAndroidScreenshot({
        name: 'discover-360dp-light-de-no-photo',
        artifactsDirectory: dir,
        recentCommands,
        failures,
        writeDiagnostics: async (path, content) => { written.set(path, content) },
        runAdb: mockAdb,
      })).rejects.toThrow(/discover-360dp-light-de-no-photo\.png during pull: adb pull exited 1 with no output \[adbState=device, deviceBytes=272643, devicePng=true, runnerBytes=missing\]/)

      // Simulate catch block attempting a second fallback screenshot that also fails (verify phase).
      await expect(captureVerifiedAndroidScreenshot({
        name: 'offline-catalog-failure',
        artifactsDirectory: dir,
        recentCommands,
        failures,
        writeDiagnostics: async (path, content) => { written.set(path, content) },
        runAdb: async (args) => {
          if (args[0] === 'pull') {
            writeFileSync(args[2]!, new Uint8Array(0))
            return { exitCode: 0, signal: null, durationMs: 10, stdout: '', stderr: '' }
          }
          return mockAdb(args)
        },
      })).rejects.toThrow(/offline-catalog-failure\.png during verify: pulled PNG invalid \(empty file, size=0\)/)

      const saved = JSON.parse(written.get(join(dir, 'android-screenshot-transfer.json'))!) as { failures: ScreenshotFailureDiagnostic[] }
      expect(saved.failures).toHaveLength(2)
      expect(saved.failures[0]!.name).toBe('discover-360dp-light-de-no-photo')
      expect(saved.failures[0]!.phase).toBe('pull')
      expect(saved.failures[0]!.deviceState).toEqual({
        adbState: 'device',
        deviceFile: { exists: true, sizeBytes: 272643, permissions: '-rw-rw-rw-' },
        devicePngHeader: { hex: '89504e470d0a1a0a', validPngHeader: true },
        deviceTmpSpace: { totalKb: 6012340, usedKb: 1234560, availableKb: 4777780, usePercent: 21 },
        displaySize: 'Physical size: 1080x2400; Override size: 720x1600',
        logcatWarnings: ['12-14 14:03:00.123 100 100 W adbd: sync closed for <home>/secret'],
      })
      expect(saved.failures[0]!.recentCommands).toEqual(recentCommands)
      expect(saved.failures[1]!.name).toBe('offline-catalog-failure')
      expect(saved.failures[1]!.phase).toBe('verify')
      expect(saved.failures[1]!.runnerFile).toMatchObject({ exists: true, sizeBytes: 0, validPng: false, reason: 'empty file' })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
