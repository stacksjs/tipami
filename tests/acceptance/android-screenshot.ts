import { Buffer } from 'node:buffer'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
const PNG_SIGNATURE_HEX = '89504e470d0a1a0a'
const MAX_SNIPPET_LENGTH = 240
const MAX_ARG_LENGTH = 160
const MAX_LOGCAT_LINES = 12
const MAX_LOGCAT_LINE_LENGTH = 200
const MAX_RECENT_COMMANDS = 25
const MAX_RECORDED_FAILURES = 10

export interface AdbCommandResult {
  exitCode: number | null
  signal: string | null
  durationMs: number
  stdout: string
  stderr: string
  timedOut?: boolean
}

export interface RedactedAdbCommand {
  at: number
  args: string[]
  exitCode: number | null
  durationMs: number
  stdoutBytes: number
  stderrBytes: number
  errorSnippet?: string
}

export interface PngVerification {
  exists: boolean
  sizeBytes: number | null
  validPng: boolean
  width: number | null
  height: number | null
  reason?: string
}

export interface ScreenshotCommandSummary {
  exitCode: number | null
  signal: string | null
  durationMs: number
  timedOut: boolean
  stdout: string
  stderr: string
}

export interface ScreenshotDeviceState {
  adbState: string | null
  deviceFile: { exists: boolean, sizeBytes: number | null, permissions: string | null }
  devicePngHeader: { hex: string | null, validPngHeader: boolean }
  deviceTmpSpace: { totalKb: number, usedKb: number, availableKb: number, usePercent: number } | null
  displaySize: string | null
  logcatWarnings: string[]
}

export interface ScreenshotFailureDiagnostic {
  name: string
  at: string
  phase: 'screencap' | 'pull' | 'verify'
  screencap: ScreenshotCommandSummary
  pull: ScreenshotCommandSummary | null
  runnerFile: PngVerification
  deviceState: ScreenshotDeviceState
  recentCommands: RedactedAdbCommand[]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripUrlQueryAndHash(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.protocol === 'tipami:')
      return `${url.protocol}//${url.host}${url.pathname}${url.search || url.hash ? '?[redacted]' : ''}`
    return `${url.origin}${url.pathname}${url.search || url.hash ? '?[redacted]' : ''}`
  }
  catch {
    return '[url]'
  }
}

/**
 * Bound and redact diagnostic text so Android transfer failures never retain
 * credentials, tokens, emails, query strings, or host home directories.
 */
export function redactAndroidDiagnosticText(text: string, artifactsDirectory?: string, maxLength = MAX_SNIPPET_LENGTH): string {
  let cleaned = text.replace(/\r\n?/g, '\n')
  if (artifactsDirectory)
    cleaned = cleaned.replace(new RegExp(escapeRegExp(artifactsDirectory), 'g'), '<artifacts>')
  cleaned = cleaned
    .replace(/\/(?:Users|home)\/[^/\s'"]+/g, '<home>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"]+/g, '<home>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(token|secret|password|authorization|cookie|session)\s*[:=]\s*[^\s,;'"&]+/gi, '$1=[redacted]')
    .replace(/\S+@\S+\.\S+/g, '[email]')
    .replace(/\b(?:https?|tipami):\/\/[^\s'"<>]+/gi, match => stripUrlQueryAndHash(match))
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxLength)
    return cleaned
  return `${cleaned.slice(0, Math.max(0, maxLength - 3))}...`
}

export function redactAdbArgs(args: readonly string[], artifactsDirectory?: string): string[] {
  if (args[0] === 'shell' && args[1] === 'input' && args[2] === 'text')
    return ['shell', 'input', 'text', '[redacted]']
  return args.map(arg => redactAndroidDiagnosticText(arg, artifactsDirectory, MAX_ARG_LENGTH))
}

export function verifyPngBytes(bytes: Uint8Array): PngVerification {
  const sizeBytes = bytes.byteLength
  if (sizeBytes < 33) {
    return {
      exists: true,
      sizeBytes,
      validPng: false,
      width: null,
      height: null,
      reason: sizeBytes === 0 ? 'empty file' : 'truncated PNG',
    }
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return {
        exists: true,
        sizeBytes,
        validPng: false,
        width: null,
        height: null,
        reason: 'invalid PNG signature',
      }
    }
  }
  const chunkType = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
  if (chunkType !== 'IHDR') {
    return {
      exists: true,
      sizeBytes,
      validPng: false,
      width: null,
      height: null,
      reason: 'missing IHDR chunk',
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  if (width < 1 || height < 1) {
    return {
      exists: true,
      sizeBytes,
      validPng: false,
      width,
      height,
      reason: 'invalid PNG dimensions',
    }
  }
  return { exists: true, sizeBytes, validPng: true, width, height }
}

export async function verifyPngFile(path: string): Promise<PngVerification> {
  try {
    const info = await stat(path)
    if (!info.isFile())
      return { exists: false, sizeBytes: null, validPng: false, width: null, height: null, reason: 'not a file' }
    const data = await readFile(path)
    return verifyPngBytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  }
  catch {
    return { exists: false, sizeBytes: null, validPng: false, width: null, height: null, reason: 'file missing on runner' }
  }
}

export function parseDeviceFileStat(output: string): ScreenshotDeviceState['deviceFile'] {
  const line = output.split(/\r?\n/).map(entry => entry.trim()).find(entry => /^[-dlcbps][rwxstST-]{9}(?=\s)/.test(entry))
  if (!line)
    return { exists: false, sizeBytes: null, permissions: null }
  const match = /^([-dlcbps][rwxstST-]{9})\s+\d+\s+\S+\s+\S+\s+(\d+)\b/.exec(line)
  if (!match)
    return { exists: true, sizeBytes: null, permissions: line.slice(0, 10) }
  return {
    exists: true,
    sizeBytes: Number(match[2]),
    permissions: match[1]!,
  }
}

export function parsePngHexHeader(output: string): ScreenshotDeviceState['devicePngHeader'] {
  const bytes = output.toLowerCase().match(/\b[0-9a-f]{2}\b/g)?.slice(0, 8)
  if (!bytes || bytes.length === 0)
    return { hex: null, validPngHeader: false }
  const hex = bytes.join('')
  return { hex, validPngHeader: hex === PNG_SIGNATURE_HEX }
}

export function parseDeviceDiskSpace(output: string): ScreenshotDeviceState['deviceTmpSpace'] {
  const lines = output.split(/\r?\n/).map(entry => entry.trim()).filter(Boolean)
  for (const line of lines.slice(1)) {
    const match = /^\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+\S+/.exec(line)
    if (match) {
      return {
        totalKb: Number(match[1]),
        usedKb: Number(match[2]),
        availableKb: Number(match[3]),
        usePercent: Number(match[4]),
      }
    }
  }
  return null
}

export function parseDisplaySize(output: string): string | null {
  const sizes = output.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /^(?:Physical|Override) size:\s*\d+x\d+$/i.test(line))
  return sizes.length ? sizes.join('; ').slice(0, 120) : null
}

export function filterScreenshotLogcat(output: string, artifactsDirectory?: string): string[] {
  return output.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /\b(?:screencap|SurfaceFlinger|adbd|BufferQueue|GraphicBuffer)\b/i.test(line)
      && /(?:^|[ \t])[WEF](?:\/|[ \t])/.test(line))
    .slice(-MAX_LOGCAT_LINES)
    .map(line => redactAndroidDiagnosticText(line, artifactsDirectory, MAX_LOGCAT_LINE_LENGTH))
}

function summarizeCommand(result: AdbCommandResult, artifactsDirectory: string): ScreenshotCommandSummary {
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    durationMs: result.durationMs,
    timedOut: Boolean(result.timedOut),
    stdout: redactAndroidDiagnosticText(result.stdout, artifactsDirectory),
    stderr: redactAndroidDiagnosticText(result.stderr, artifactsDirectory),
  }
}

async function probeDeviceState(
  runAdb: (args: string[], timeoutMs?: number) => Promise<AdbCommandResult>,
  deviceImage: string,
  artifactsDirectory: string,
): Promise<ScreenshotDeviceState> {
  const safeRun = async (args: string[]) => runAdb(args, 10_000).catch((): AdbCommandResult => ({
    exitCode: null,
    signal: null,
    durationMs: 0,
    stdout: '',
    stderr: 'probe failed',
  }))

  const [stateRes, statRes, headerRes, dfRes, sizeRes, logcatRes] = await Promise.all([
    safeRun(['get-state']),
    safeRun(['shell', 'ls', '-l', deviceImage]),
    safeRun(['shell', 'od', '-An', '-tx1', '-N', '8', deviceImage]),
    safeRun(['shell', 'df', '-k', '/data/local/tmp']),
    safeRun(['shell', 'wm', 'size']),
    safeRun(['logcat', '-d', '-t', '60', '-s', 'screencap:W', 'SurfaceFlinger:E', 'adbd:W']),
  ])

  const stateText = redactAndroidDiagnosticText(stateRes.stdout || stateRes.stderr, artifactsDirectory, 80)
  return {
    adbState: stateRes.exitCode === 0 ? (stateText || 'device') : (stateText ? `error(${stateRes.exitCode ?? 'null'}): ${stateText}` : `error(${stateRes.exitCode ?? 'null'})`),
    deviceFile: statRes.exitCode === 0 ? parseDeviceFileStat(statRes.stdout) : { exists: false, sizeBytes: null, permissions: null },
    devicePngHeader: headerRes.exitCode === 0 ? parsePngHexHeader(headerRes.stdout) : { hex: null, validPngHeader: false },
    deviceTmpSpace: dfRes.exitCode === 0 ? parseDeviceDiskSpace(dfRes.stdout) : null,
    displaySize: sizeRes.exitCode === 0 ? parseDisplaySize(sizeRes.stdout) : null,
    logcatWarnings: logcatRes.exitCode === 0 ? filterScreenshotLogcat(logcatRes.stdout, artifactsDirectory) : [],
  }
}

export async function captureVerifiedAndroidScreenshot(options: {
  name: string
  artifactsDirectory: string
  deviceImage?: string
  runAdb: (args: string[], timeoutMs?: number) => Promise<AdbCommandResult>
  recentCommands: readonly RedactedAdbCommand[]
  failures: ScreenshotFailureDiagnostic[]
  writeDiagnostics?: (path: string, content: string) => Promise<unknown>
}): Promise<{ name: string, sizeBytes: number, width: number, height: number }> {
  const deviceImage = options.deviceImage ?? '/data/local/tmp/tipami-acceptance.png'
  const destination = resolve(options.artifactsDirectory, `${options.name}.png`)
  const writeDiagnostics = options.writeDiagnostics ?? ((path, content) => Bun.write(path, content))

  const screencap = await options.runAdb(['shell', 'screencap', '-p', deviceImage])
  let pull: AdbCommandResult | null = null
  let phase: 'screencap' | 'pull' | 'verify' | null = screencap.exitCode === 0 ? null : 'screencap'

  if (!phase) {
    pull = await options.runAdb(['pull', deviceImage, destination])
    if (pull.exitCode !== 0)
      phase = 'pull'
  }

  const runnerFile = await verifyPngFile(destination)
  if (!phase && !runnerFile.validPng)
    phase = 'verify'

  if (!phase) {
    return {
      name: options.name,
      sizeBytes: runnerFile.sizeBytes!,
      width: runnerFile.width!,
      height: runnerFile.height!,
    }
  }

  const deviceState = await probeDeviceState(options.runAdb, deviceImage, options.artifactsDirectory)
  const record: ScreenshotFailureDiagnostic = {
    name: options.name,
    at: new Date().toISOString(),
    phase,
    screencap: summarizeCommand(screencap, options.artifactsDirectory),
    pull: pull ? summarizeCommand(pull, options.artifactsDirectory) : null,
    runnerFile,
    deviceState,
    recentCommands: options.recentCommands.slice(-MAX_RECENT_COMMANDS),
  }

  if (options.failures.length >= MAX_RECORDED_FAILURES)
    options.failures.shift()
  options.failures.push(record)

  await writeDiagnostics(
    resolve(options.artifactsDirectory, 'android-screenshot-transfer.json'),
    JSON.stringify({ failures: options.failures }, null, 2),
  ).catch(() => {})

  const detail = phase === 'screencap'
    ? `screencap exited ${record.screencap.exitCode}${record.screencap.stderr || record.screencap.stdout ? ` (${record.screencap.stderr || record.screencap.stdout})` : ''}`
    : phase === 'pull'
      ? `adb pull exited ${record.pull?.exitCode}${record.pull?.stderr || record.pull?.stdout ? ` (${record.pull?.stderr || record.pull?.stdout})` : ' with no output'}`
      : `pulled PNG invalid (${runnerFile.reason ?? 'unknown'}, size=${runnerFile.sizeBytes ?? 0})`

  throw new Error(
    `Android screenshot transfer failed for ${options.name}.png during ${phase}: ${detail} `
    + `[adbState=${deviceState.adbState ?? 'unknown'}, deviceBytes=${deviceState.deviceFile.sizeBytes ?? 'missing'}, `
    + `devicePng=${deviceState.devicePngHeader.validPngHeader}, runnerBytes=${runnerFile.sizeBytes ?? 'missing'}]`,
  )
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}
