import type { AdbCommandResult } from './android-screenshot'
import { redactAndroidDiagnosticText } from './android-screenshot'

export type AndroidNode = Record<string, string>
export type HorizontalDirection = 'start' | 'end'

export interface HorizontalScrollAttempt {
  at: number
  target: string
  row: string
  bounds?: string
  visibleControls: string[]
  outcome: 'dump failed' | 'missing row' | 'found' | 'swipe start' | 'swipe end' | 'waiting'
  direction: HorizontalDirection
  stalledCount: number
  reversals: number
  signatureChanged: boolean | null
  gestureDurationMs?: number
  dumpError?: string
}

export interface HorizontalSwipeGesture {
  direction: HorizontalDirection
  from: number
  to: number
  y: number
}

export type UiAutomatorDumpCheck =
  | { ok: true }
  | { ok: false, reason: string }

export function visibleBounds(node: AndroidNode): [number, number, number, number] | undefined {
  const points = node.bounds?.match(/-?\d+/g)?.map(Number)
  if (points?.length !== 4)
    return

  const [left, top, right, bottom] = points as [number, number, number, number]
  if (left < right && top < bottom)
    return [left, top, right, bottom]
}

export function verticalScrollBounds(nodes: AndroidNode[], scope?: string | { package: string }) {
  // Craft identifies the viewport on the refresh wrapper. Android reports
  // scrollability on its child, so an explicit wrapper needs only bounds.
  if (typeof scope === 'string')
    return nodes.filter(node => node['resource-id'] === scope).map(visibleBounds).find(Boolean)
  return nodes
    .filter(node => !scope || node.package === scope.package)
    .filter(node => node.scrollable === 'true' && !/HorizontalScrollView/i.test(node.class ?? ''))
    .map(visibleBounds)
    .filter((frame): frame is [number, number, number, number] => Boolean(frame))
    .sort((a, b) => (b[3] - b[1]) - (a[3] - a[1]))[0]
}

/** UIAutomator clips bounds to the visible portion of a control. Measure that portion in dp. */
export function androidTapTarget(densityReport: string, minimumDp: number): (node: AndroidNode) => boolean {
  const dpi = Number(densityReport.match(/Override density:\s*(\d+)/)?.[1] ?? densityReport.match(/Physical density:\s*(\d+)/)?.[1])
  if (!Number.isFinite(dpi) || dpi <= 0)
    throw new Error('Expected Android display density from wm density')
  const minimum = Math.ceil(minimumDp * dpi / 160)
  return (node) => {
    const bounds = visibleBounds(node)
    return Boolean(bounds && bounds[2] - bounds[0] >= minimum && bounds[3] - bounds[1] >= minimum)
  }
}

export function visibleHeight(node: AndroidNode): number {
  const bounds = visibleBounds(node)
  return bounds ? bounds[3] - bounds[1] : 0
}

export function parseAndroidUiNodes(xml: string): AndroidNode[] {
  return Array.from(xml.matchAll(/<node\s+([^>]+)>/g), ([, attributes]) =>
    Object.fromEntries(Array.from(attributes!.matchAll(/([\w:-]+)="([^"]*)"/g), match => [match[1]!, match[2]!])),
  )
}

/**
 * Android's `uiautomator dump` can exit with code 0 while writing an error
 * (e.g. `ERROR: null root node returned by UiTestAutomationBridge.`) to stderr
 * and leaving the previous XML file untouched on disk. Require explicit dump
 * confirmation on stdout and no ERROR diagnostics so callers never read stale XML.
 */
export function isValidUiAutomatorDump(
  result: Pick<AdbCommandResult, 'exitCode' | 'stdout' | 'stderr' | 'timedOut'>,
  outputPath: string,
  artifactsDirectory?: string,
): UiAutomatorDumpCheck {
  if (result.timedOut)
    return { ok: false, reason: 'uiautomator dump timed out' }

  const stderrError = /\bERROR:/i.test(result.stderr)
  const stdoutError = /\bERROR:/i.test(result.stdout)
  if (result.exitCode !== 0 || stderrError || stdoutError) {
    const raw = (stderrError ? result.stderr : '') || (stdoutError ? result.stdout : '') || result.stderr || result.stdout || `exit code ${result.exitCode ?? 'null'}`
    return { ok: false, reason: redactAndroidDiagnosticText(raw, artifactsDirectory) }
  }

  if (!result.stdout.includes('dumped to:') || !result.stdout.includes(outputPath)) {
    const raw = result.stderr || result.stdout || 'missing uiautomator dump confirmation'
    return { ok: false, reason: redactAndroidDiagnosticText(raw, artifactsDirectory) }
  }

  return { ok: true }
}

export function shouldRecordAdbErrorSnippet(
  args: readonly string[],
  result: Pick<AdbCommandResult, 'exitCode' | 'stderr'>,
): boolean {
  if (args.includes('text'))
    return false
  return result.exitCode !== 0 || /\bERROR:/i.test(result.stderr)
}

export interface HorizontalScrollControllerOptions {
  initialSwipes?: number
  reversedSwipes?: number
  stalledSwipesToReverse?: number
  maxReversals?: number
}

/**
 * Coordinates horizontal row scanning across transient Android swipe stalls.
 *
 * A single stalled or recomposition-eaten swipe leaves the row signature
 * unchanged; require `stalledSwipesToReverse` consecutive unchanged swipes
 * before treating that edge as reached, and allow reversing back to the
 * original direction (`maxReversals = 2`) so the driver never surrenders at
 * the opposite edge while time remains in the waitFor window.
 */
export function createHorizontalScrollController(
  target: string,
  rowId: string,
  toward: HorizontalDirection,
  options: HorizontalScrollControllerOptions = {},
) {
  const initialSwipes = options.initialSwipes ?? 6
  const reversedSwipes = options.reversedSwipes ?? 8
  const stalledSwipesToReverse = options.stalledSwipesToReverse ?? 2
  const maxReversals = options.maxReversals ?? 2

  let direction: HorizontalDirection = toward
  let remaining = initialSwipes
  let reversals = 0
  let stalledCount = 0
  let lastSignature = ''

  function reverseDirection() {
    direction = direction === 'end' ? 'start' : 'end'
    reversals++
    remaining = reversedSwipes
    stalledCount = 0
    lastSignature = ''
  }

  function step(input: {
    nodes: AndroidNode[]
    matches: (node: AndroidNode) => boolean
    dumpError?: string | null
    at?: number
  }): {
    found?: AndroidNode
    swipe?: HorizontalSwipeGesture
    attempt: HorizontalScrollAttempt
  } {
    const at = input.at ?? Date.now()
    if (input.dumpError) {
      const attempt: HorizontalScrollAttempt = {
        at,
        target,
        row: rowId,
        visibleControls: [],
        outcome: 'dump failed',
        direction,
        stalledCount,
        reversals,
        signatureChanged: null,
        dumpError: input.dumpError,
      }
      return { attempt }
    }

    const row = input.nodes.find(node => node['resource-id'] === rowId)
    const bounds = row && visibleBounds(row)
    const attempt: HorizontalScrollAttempt = {
      at,
      target,
      row: rowId,
      bounds: row?.bounds,
      visibleControls: [],
      outcome: 'missing row',
      direction,
      stalledCount,
      reversals,
      signatureChanged: null,
    }
    if (!bounds)
      return { attempt }

    const [left, top, right, bottom] = bounds
    const inRow = input.nodes.filter((node) => {
      const frame = visibleBounds(node)
      return Boolean(frame && frame[0] >= left && frame[2] <= right && frame[1] >= top && frame[3] <= bottom && node.enabled === 'true')
    })
    attempt.visibleControls = inRow.flatMap(node => node['resource-id'] ? [node['resource-id']] : [])

    const button = inRow.find(input.matches)
    if (button) {
      attempt.outcome = 'found'
      return { found: button, attempt }
    }

    const signature = inRow
      .map(node => `${node['resource-id'] ?? ''}|${node.text ?? ''}|${node['content-desc'] ?? ''}|${node.bounds ?? ''}`)
      .join(';')

    if (lastSignature) {
      const changed = signature !== lastSignature
      attempt.signatureChanged = changed
      if (changed) {
        stalledCount = 0
      }
      else {
        stalledCount++
        if (stalledCount >= stalledSwipesToReverse) {
          if (reversals < maxReversals)
            reverseDirection()
          else
            remaining = 0
        }
      }
    }

    if (remaining === 0 && stalledCount < stalledSwipesToReverse && reversals < maxReversals)
      reverseDirection()

    attempt.direction = direction
    attempt.stalledCount = stalledCount
    attempt.reversals = reversals
    attempt.outcome = 'waiting'

    if (remaining > 0) {
      attempt.outcome = direction === 'end' ? 'swipe end' : 'swipe start'
      remaining--
      lastSignature = signature
      const leading = Math.round(left + (right - left) * 0.2)
      const trailing = Math.round(right - (right - left) * 0.2)
      const [from, to] = direction === 'end' ? [trailing, leading] : [leading, trailing]
      const y = Math.round((top + bottom) / 2)
      return {
        swipe: { direction, from, to, y },
        attempt,
      }
    }

    return { attempt }
  }

  return { step }
}
