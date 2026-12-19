import { readFileSync, writeFileSync } from 'node:fs'

export type IosAppProcessState = 'notRunning' | 'runningBackgroundSuspended' | 'runningBackground' | 'runningForeground' | 'unknown'
export type IosLaunchEventPhase = 'before' | 'after' | 'terminate'

export interface IosLaunchDriverEvent {
  attempt: number
  phase: IosLaunchEventPhase
  priorState: IosAppProcessState
  afterState?: IosAppProcessState
  elapsedMs?: number
  timestampMs: number
  controllerReceivedAtMs?: number
}

export interface IosLifecycleTimeline {
  windowStartMs: number | null
  issueAtMs: number | null
  previousProcessExitAtMs: number | null
  springBoardLaunchAtMs: number | null
  runningBoardCreateAtMs: number | null
  launchdSpawnAtMs: number | null
  appScriptStartedAtMs: number | null
  nativeAppReadyAtMs: number | null
  mainRunLoopIdleAtMs: number | null
  eventCounts: {
    springBoard: number
    runningBoard: number
    launchd: number
    appScript: number
    nativeApp: number
    idle: number
  }
}

export interface IosXcresultFailure {
  result: string | null
  failureCount: number
  isLaunchTimeout: boolean
  isProgressPostTimeout: boolean
  failureKind: 'launch-timeout' | 'progress-post-timeout' | 'assertion-failure' | 'unknown' | 'none'
  lineNumber: number | null
  failedCommand: string | null
}

export type IosFailureCategory
  = | 'initial-launch-deadline'
    | 'relaunch-deadline'
    | 'driver-progress-timeout'
    | 'script-fetch-timeout'
    | 'installed-journey-failure'

export type IosLaunchBottleneckStage
  = | 'before-script-fetch'
    | 'before-springboard'
    | 'springboard-to-runningboard'
    | 'runningboard-to-app-script'
    | 'app-script-to-xctest-idle'
    | 'controller-progress-post'
    | 'none'

export interface IosNoteTiming {
  receivedAt: number
  driverStartedAt?: number
  bodyReadMs?: number
  responseReadyMs?: number
  failedMs?: number
}

export async function acknowledgeIosNote(
  request: Request,
  timings: IosNoteTiming[],
  observe: (line: string, receivedAt: number) => void,
): Promise<Response> {
  const start = performance.now()
  const timing: IosNoteTiming = { receivedAt: Date.now() }
  timings.push(timing)
  const timestamp = request.headers.get('X-Tipami-Note-Started')
  if (timestamp && /^\d{13}$/.test(timestamp))
    timing.driverStartedAt = Number(timestamp)
  try {
    const line = (await request.text()).trim()
    timing.bodyReadMs = Math.round(performance.now() - start)
    observe(line, timing.receivedAt)
    const response = new Response('ok')
    timing.responseReadyMs = Math.round(performance.now() - start)
    return response
  }
  catch (error) {
    timing.failedMs = Math.round(performance.now() - start)
    throw error
  }
}

export interface IosLaunchDiagnosisInput {
  journey: string
  bundleId: string
  scriptRequestedAtMs: number[]
  launchEvents: IosLaunchDriverEvent[]
  noteRequestCount: number
  noteTimings?: IosNoteTiming[]
  journeyNoteCount: number
  screenshotRequestCount: number
  execCheckpoints: Array<{ name: string, receivedAt: number }>
  verifiedJourneys: string[]
  eventLoopDelays: Array<{ observedAt: number, delayMs: number }>
  lifecycleLogText?: string
  testSummaryJsonText?: string
  failedAtMs: number
}

export interface IosLaunchDiagnosis {
  journey: string
  bundleId: string
  failureCategory: IosFailureCategory
  bottleneckStage: IosLaunchBottleneckStage
  launchAttempt: number
  completedLaunchCount: number
  inFlightLaunchAttempt: number | null
  clockOriginMs: number
  failedAtMs: number
  scriptRequestCount: number
  firstScriptRequestedAtMs: number | null
  noteRequestCount: number
  noteTimings?: IosNoteTiming[]
  journeyNoteCount: number
  screenshotRequestCount: number
  execCheckpointCount: number
  lastExecCheckpoint: string | null
  verifiedJourneys: string[]
  maxEventLoopDelayMs: number
  maxJourneyDelayMs: number | null
  eventLoopDelayCount: number
  peakEventLoopDelayAtMs: number | null
  xctest: IosXcresultFailure
  driverLaunchEvents: IosLaunchDriverEvent[]
  lifecycle: IosLifecycleTimeline
  stagesMs: {
    scriptToLaunchBeforeMs: number | null
    terminateToSpringBoardMs: number | null
    springBoardToRunningBoardMs: number | null
    runningBoardToAppScriptMs: number | null
    launchBeforeToAppScriptMs: number | null
    launchBeforeToFailureMs: number | null
    appScriptAfterFailureMs: number | null
  }
}

export const IOS_LAUNCH_DIAG_MARKER = 'launch-diag '

const allowedStates = new Set<string>([
  'notRunning',
  'runningBackgroundSuspended',
  'runningBackground',
  'runningForeground',
  'unknown',
])

const allowedPhases = new Set<string>(['before', 'after', 'terminate'])

const propertyAnchor = '    private var passwordSaveMonitorInstalled = false'
const launchAnchor = '        case "launch": app.launch()'
const terminateAnchor = '        case "terminate": app.terminate()'

/**
 * Shared simulator lifecycle log predicate for capturing SpringBoard,
 * RunningBoard, launchd_sim, Craft hybrid startup, and idle diagnostics (#212).
 */
export function iosLifecycleLogPredicate(bundleId: string): string {
  return [
    `(process IN {"SpringBoard", "runningboardd", "launchd_sim"} AND eventMessage CONTAINS "${bundleId}")`,
    '(process == "Tipami" AND (eventMessage CONTAINS[c] "animations are idle" OR eventMessage CONTAINS[c] "main run loop idle" OR eventMessage BEGINSWITH "[craft animations]"))',
    '(process == "Tipami" AND (eventMessage BEGINSWITH "[craft hybrid] app script " OR eventMessage BEGINSWITH "[craft hybrid] nativeApp "))',
    '(process == "CraftDriverUITests-Runner" AND eventMessage BEGINSWITH "[tipami xctest] issue attempt=")',
    '(subsystem == "craft.native" AND (eventMessage BEGINSWITH "[checkout tracking]" OR eventMessage BEGINSWITH "Uncaught "))',
  ].join(' OR ')
}

/**
 * Instrument a generated temporary DriverTests.swift so each `launch` and
 * `terminate` step emits a redacted JSON timestamp note on the shared runner
 * clock without changing `app.launch()`, assertions, or deadlines (#212).
 */
export function instrumentLaunchDiagnostics(driverSourcePath: string): boolean {
  const source = readFileSync(driverSourcePath, 'utf8')
  if (source.includes(IOS_LAUNCH_DIAG_MARKER))
    return true
  if (!source.includes(propertyAnchor) || !source.includes(launchAnchor) || !source.includes(terminateAnchor))
    return false

  const propertyAddition = [
    propertyAnchor,
    '    private var launchAttemptCount = 0',
    '',
    // Log only the attempt. Issue descriptions can contain receipt details.
    '    override func record(_ issue: XCTIssue) {',
    '        NSLog("[tipami xctest] issue attempt=%ld", launchAttemptCount)',
    '        super.record(issue)',
    '    }',
    '',
    '    private func launchStateName(_ state: XCUIApplication.State) -> String {',
    '        switch state {',
    '        case .notRunning: return "notRunning"',
    '        case .runningBackgroundSuspended: return "runningBackgroundSuspended"',
    '        case .runningBackground: return "runningBackground"',
    '        case .runningForeground: return "runningForeground"',
    '        default: return "unknown"',
    '        }',
    '    }',
    '',
    '    private func emitLaunchDiag(_ payload: [String: Any]) {',
    '        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),',
    '              let json = String(data: data, encoding: .utf8) else { return }',
    `        let text = "${IOS_LAUNCH_DIAG_MARKER}\\(json)"`,
    '        print("DRIVER \\(text)")',
    '        if bundledJourney { return }',
    '        guard let url = URL(string: control + "/note") else { return }',
    '        var request = URLRequest(url: url)',
    '        request.httpMethod = "POST"',
    '        request.httpBody = Data(text.utf8)',
    '        let done = XCTestExpectation(description: "launch-diag")',
    '        URLSession.shared.dataTask(with: request) { _, _, _ in done.fulfill() }.resume()',
    '        _ = XCTWaiter().wait(for: [done], timeout: 3)',
    '    }',
  ].join('\n')

  const launchReplacement = [
    '        case "launch":',
    '            launchAttemptCount += 1',
    '            let launchAttempt = launchAttemptCount',
    '            let launchPriorState = launchStateName(app.state)',
    '            let launchStarted = Date()',
    '            emitLaunchDiag([',
    '                "attempt": launchAttempt,',
    '                "phase": "before",',
    '                "priorState": launchPriorState,',
    '                "timestampMs": Int64((launchStarted.timeIntervalSince1970 * 1000.0).rounded()),',
    '            ])',
    '            app.launch()',
    '            let launchFinished = Date()',
    '            emitLaunchDiag([',
    '                "attempt": launchAttempt,',
    '                "phase": "after",',
    '                "priorState": launchPriorState,',
    '                "afterState": launchStateName(app.state),',
    '                "elapsedMs": Int((launchFinished.timeIntervalSince(launchStarted) * 1000.0).rounded()),',
    '                "timestampMs": Int64((launchFinished.timeIntervalSince1970 * 1000.0).rounded()),',
    '            ])',
  ].join('\n')

  const terminateReplacement = [
    '        case "terminate":',
    '            let terminatePriorState = launchStateName(app.state)',
    '            app.terminate()',
    '            emitLaunchDiag([',
    '                "attempt": launchAttemptCount,',
    '                "phase": "terminate",',
    '                "priorState": terminatePriorState,',
    '                "afterState": launchStateName(app.state),',
    '                "timestampMs": Int64((Date().timeIntervalSince1970 * 1000.0).rounded()),',
    '            ])',
  ].join('\n')

  // Timestamp only progress posts. Report the client result after fulfilling
  // the expectation so diagnostic output cannot delay the acknowledgement.
  const wait = '        wait(for: [done], timeout: 15)'
  const postAnchor = ['        URLSession.shared.dataTask(with: request) { _, _, _ in done.fulfill() }.resume()', wait].join('\n')
  const postReplacement = [
    '        let started = Int64((Date().timeIntervalSince1970 * 1000).rounded())',
    '        if path == "/note" { request.setValue(String(started), forHTTPHeaderField: "X-Tipami-Note-Started") }',
    '        URLSession.shared.dataTask(with: request) { _, response, error in',
    '            let ended = Int64((Date().timeIntervalSince1970 * 1000).rounded())',
    '            done.fulfill()',
    '            if path == "/note" {',
    '                let status = (response as? HTTPURLResponse)?.statusCode ?? 0',
    '                let code = (error as NSError?)?.code ?? 0',
    '                print("DRIVER note-completion started=\\(started) ended=\\(ended) status=\\(status) error=\\(code)")',
    '            }',
    '        }.resume()',
    wait,
    '        let returned = Int64((Date().timeIntervalSince1970 * 1000).rounded())',
    '        if path == "/note" && returned - started >= 15000 {',
    '            print("DRIVER note-wait started=\\(started) returned=\\(returned)")',
    '        }',
  ].join('\n')
  const updated = source
    .replace(postAnchor, postReplacement)
    .replace(propertyAnchor, propertyAddition)
    .replace(launchAnchor, launchReplacement)
    .replace(terminateAnchor, terminateReplacement)

  writeFileSync(driverSourcePath, updated)
  return true
}

function parseNonNegativeInt(value: unknown, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value))
    return null
  const rounded = Math.round(value)
  return rounded >= 0 && rounded <= max ? rounded : null
}

/**
 * Parse a redacted `launch-diag` driver note, keeping only fixed schema fields
 * (attempt number, phase, allowlisted XCUIApplication states, and timestamps).
 */
export function parseLaunchDiagnostic(line: string, controllerReceivedAtMs?: number): IosLaunchDriverEvent | null {
  if (!line.startsWith(IOS_LAUNCH_DIAG_MARKER))
    return null
  let raw: unknown
  try {
    raw = JSON.parse(line.slice(IOS_LAUNCH_DIAG_MARKER.length))
  }
  catch {
    return null
  }
  if (!raw || typeof raw !== 'object')
    return null
  const record = raw as Record<string, unknown>
  const attempt = parseNonNegativeInt(record.attempt, 100)
  const timestampMs = parseNonNegativeInt(record.timestampMs, 9_999_999_999_999)
  const phase = typeof record.phase === 'string' && allowedPhases.has(record.phase)
    ? record.phase as IosLaunchEventPhase
    : null
  const priorState = typeof record.priorState === 'string' && allowedStates.has(record.priorState)
    ? record.priorState as IosAppProcessState
    : null
  if (attempt === null || timestampMs === null || !phase || !priorState)
    return null

  const afterState = typeof record.afterState === 'string' && allowedStates.has(record.afterState)
    ? record.afterState as IosAppProcessState
    : undefined
  const elapsedMs = parseNonNegativeInt(record.elapsedMs, 1_200_000) ?? undefined

  return {
    attempt,
    phase,
    priorState,
    ...(afterState ? { afterState } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    timestampMs,
    ...(controllerReceivedAtMs !== undefined ? { controllerReceivedAtMs } : {}),
  }
}

const compactLogLinePattern = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}\.\d{3})(?:([+-]\d{2}:?\d{2}|Z))?\s+\S+\s+(\S+)\[[^\]]+\]\s*(.*)$/

function parseLogTimestampMs(datePart: string, timePart: string, tzPart?: string): number | null {
  const normalizedTz = !tzPart || tzPart === 'Z'
    ? 'Z'
    : tzPart.includes(':')
      ? tzPart
      : `${tzPart.slice(0, 3)}:${tzPart.slice(3)}`
  const ms = Date.parse(`${datePart}T${timePart}${normalizedTz}`)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Extract only milestone timestamps and counts from compact iOS simulator
 * lifecycle logs without retaining raw messages or user/session data.
 */
export function parseSimulatorLifecycleLog(
  logText: string,
  bundleId: string,
  windowStartMs?: number | null,
  launchAttempt?: number,
): IosLifecycleTimeline {
  const timeline: IosLifecycleTimeline = {
    windowStartMs: windowStartMs ?? null,
    issueAtMs: null,
    previousProcessExitAtMs: null,
    springBoardLaunchAtMs: null,
    runningBoardCreateAtMs: null,
    launchdSpawnAtMs: null,
    appScriptStartedAtMs: null,
    nativeAppReadyAtMs: null,
    mainRunLoopIdleAtMs: null,
    eventCounts: {
      springBoard: 0,
      runningBoard: 0,
      launchd: 0,
      appScript: 0,
      nativeApp: 0,
      idle: 0,
    },
  }
  if (!logText.trim())
    return timeline

  // The XCTest runner and Live Activity are distinct processes under the same bundle prefix.
  const appBundle = new RegExp(`(?:^|[^a-zA-Z0-9.-])${RegExp.escape(bundleId)}(?![a-zA-Z0-9.-])`)
  const exitFloorMs = windowStartMs != null ? windowStartMs - 5_000 : null
  const launchFloorMs = windowStartMs != null ? windowStartMs - 500 : null

  for (const rawLine of logText.split('\n')) {
    const match = compactLogLinePattern.exec(rawLine.trim())
    if (!match)
      continue
    const timestampMs = parseLogTimestampMs(match[1]!, match[2]!, match[3])
    if (timestampMs === null)
      continue
    if (exitFloorMs !== null && timestampMs < exitFloorMs)
      continue

    const processName = match[4]!
    const message = match[5]!

    if (processName === 'runningboardd' && appBundle.test(message) && /exited|terminated|invalidat|death/i.test(message)) {
      if (timeline.springBoardLaunchAtMs === null || timestampMs <= timeline.springBoardLaunchAtMs) {
        timeline.eventCounts.runningBoard++
        timeline.previousProcessExitAtMs = timestampMs
      }
      continue
    }
    if (processName === 'launchd_sim' && appBundle.test(message) && /exited|terminated/i.test(message)) {
      if (timeline.springBoardLaunchAtMs === null || timestampMs <= timeline.springBoardLaunchAtMs) {
        timeline.eventCounts.launchd++
        timeline.previousProcessExitAtMs = timestampMs
      }
      continue
    }

    if (launchFloorMs !== null && timestampMs < launchFloorMs)
      continue

    if (processName === 'CraftDriverUITests-Runner' && launchAttempt !== undefined
      && message.replace(/^\(Foundation\)\s+/, '') === `[tipami xctest] issue attempt=${launchAttempt}` && timestampMs >= (windowStartMs ?? 0)) {
      timeline.issueAtMs ??= timestampMs
      continue
    }

    if (processName === 'SpringBoard' && appBundle.test(message)) {
      timeline.eventCounts.springBoard++
      if (timeline.springBoardLaunchAtMs === null)
        timeline.springBoardLaunchAtMs = timestampMs
    }
    else if (processName === 'runningboardd' && appBundle.test(message)) {
      timeline.eventCounts.runningBoard++
      const creationFloor = timeline.springBoardLaunchAtMs ?? launchFloorMs
      if (timeline.runningBoardCreateAtMs === null && (creationFloor === null || timestampMs >= creationFloor)) {
        if (/executing launch|launch request|creating|bootstrap|acquiring|calculated state|new process|handshake/i.test(message)
          || timeline.springBoardLaunchAtMs !== null) {
          timeline.runningBoardCreateAtMs = timestampMs
        }
      }
    }
    else if (processName === 'launchd_sim' && appBundle.test(message)) {
      timeline.eventCounts.launchd++
      if (timeline.launchdSpawnAtMs === null)
        timeline.launchdSpawnAtMs = timestampMs
    }
    else if (processName === 'Tipami') {
      if (message.includes('[craft hybrid] app script ')) {
        timeline.eventCounts.appScript++
        if (timeline.appScriptStartedAtMs === null)
          timeline.appScriptStartedAtMs = timestampMs
      }
      else if (message.includes('[craft hybrid] nativeApp ')) {
        timeline.eventCounts.nativeApp++
        if (timeline.nativeAppReadyAtMs === null)
          timeline.nativeAppReadyAtMs = timestampMs
      }
      else if (/animations are idle|main run loop idle/i.test(message)) {
        timeline.eventCounts.idle++
        if (timeline.mainRunLoopIdleAtMs === null)
          timeline.mainRunLoopIdleAtMs = timestampMs
      }
    }
  }

  return timeline
}

const commandNamePattern = /\b(expectid|expectexact|expect|absentid|absent|tapid|tapexact|tap|scrollto|typeid|systemexpect|systemtap|launch|activate|terminate|exec)\b/i

/**
 * Parse `xcrun xcresulttool get test-results summary` JSON without retaining
 * arbitrary assertion text that could contain sensitive test values.
 */
export function parseXcresultFailure(summaryJsonText?: string): IosXcresultFailure {
  const empty: IosXcresultFailure = {
    result: null,
    failureCount: 0,
    isLaunchTimeout: false,
    isProgressPostTimeout: false,
    failureKind: 'none',
    lineNumber: null,
    failedCommand: null,
  }
  if (!summaryJsonText?.trim())
    return empty

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(summaryJsonText) as Record<string, unknown>
  }
  catch {
    return { ...empty, failureKind: 'unknown' }
  }

  const result = typeof parsed.result === 'string' ? parsed.result : null
  const failures = Array.isArray(parsed.testFailures) ? parsed.testFailures : []
  if (failures.length === 0)
    return { ...empty, result, failureKind: result === 'Failed' ? 'unknown' : 'none' }

  let isLaunchTimeout = false
  let isProgressPostTimeout = false
  let lineNumber: number | null = null
  let failedCommand: string | null = null

  for (const item of failures) {
    if (!item || typeof item !== 'object')
      continue
    const record = item as Record<string, unknown>
    const text = typeof record.failureText === 'string' ? record.failureText : ''
    const lineMatch = /DriverTests\.swift:(\d+)/.exec(text)
    if (lineMatch && lineNumber === null)
      lineNumber = Number(lineMatch[1])

    if (/Failed to launch\b|Timed out while waiting for .*launch|Wait for .* to idle|launch.*timed out|Failed to terminate\b/i.test(text))
      isLaunchTimeout = true
    if (/Asynchronous wait failed:.*\/note|Exceeded timeout.*\/note/i.test(text))
      isProgressPostTimeout = true

    if (failedCommand === null) {
      const cmdMatch = commandNamePattern.exec(text)
      if (cmdMatch)
        failedCommand = cmdMatch[1]!.toLowerCase()
    }
  }

  const failureKind: IosXcresultFailure['failureKind'] = isLaunchTimeout
    ? 'launch-timeout'
    : isProgressPostTimeout
      ? 'progress-post-timeout'
      : 'assertion-failure'

  return {
    result,
    failureCount: failures.length,
    isLaunchTimeout,
    isProgressPostTimeout,
    failureKind,
    lineNumber,
    failedCommand,
  }
}

function diffMs(start: number | null, end: number | null): number | null {
  return start !== null && end !== null ? Math.round(end - start) : null
}

/**
 * Correlate XCTest launch events, controller progress/event-loop timings,
 * xcresult summary, and simulator lifecycle logs on one clock to separate
 * iOS launch deadlines from installed journey failures (#212).
 */
export function buildIosLaunchDiagnosis(input: IosLaunchDiagnosisInput): IosLaunchDiagnosis {
  const xctest = parseXcresultFailure(input.testSummaryJsonText)
  const beforeEvents = input.launchEvents.filter(event => event.phase === 'before')
  const afterEvents = input.launchEvents.filter(event => event.phase === 'after')
  const terminateEvents = input.launchEvents.filter(event => event.phase === 'terminate')

  const completedAttempts = new Set(afterEvents.map(event => event.attempt))
  const inFlightBefore = [...beforeEvents].reverse().find(event => !completedAttempts.has(event.attempt)) ?? null
  const lastBefore = beforeEvents.at(-1) ?? null
  const lastTerminate = terminateEvents.at(-1) ?? null
  const relaunchCheckpointSeen = input.execCheckpoints.some(entry => /relaunch/i.test(entry.name))

  const launchAttempt = inFlightBefore?.attempt
    ?? lastBefore?.attempt
    ?? (relaunchCheckpointSeen ? Math.max(2, completedAttempts.size + 1) : Math.max(1, completedAttempts.size))

  const windowStartMs = inFlightBefore?.timestampMs
    ?? lastTerminate?.timestampMs
    ?? lastBefore?.timestampMs
    ?? input.scriptRequestedAtMs[0]
    ?? null

  const lifecycle = parseSimulatorLifecycleLog(input.lifecycleLogText ?? '', input.bundleId, windowStartMs, launchAttempt)
  // xcodebuild can take tens of seconds to finish collecting a failed result.
  // A launch completed during teardown did not meet the XCTest deadline.
  const failedAtMs = Math.min(lifecycle.issueAtMs ?? input.failedAtMs, input.failedAtMs)

  const firstScriptRequestedAtMs = input.scriptRequestedAtMs[0] ?? null
  let maxJourneyDelayMs = firstScriptRequestedAtMs === null ? null : 0
  let maxEventLoopDelayMs = 0
  let peakEventLoopDelayAtMs: number | null = null
  for (const sample of input.eventLoopDelays) {
    // A delayed heartbeat may straddle script fetch or diagnostic collection.
    if (firstScriptRequestedAtMs !== null) {
      const start = Math.max(firstScriptRequestedAtMs, sample.observedAt - sample.delayMs)
      const end = Math.min(sample.observedAt, failedAtMs)
      maxJourneyDelayMs = Math.max(maxJourneyDelayMs ?? 0, end - start)
    }
    if (sample.delayMs > maxEventLoopDelayMs) {
      maxEventLoopDelayMs = sample.delayMs
      peakEventLoopDelayAtMs = sample.observedAt
    }
  }

  const hasInFlightLaunch = inFlightBefore !== null
  const isLaunchFailure = xctest.isLaunchTimeout || hasInFlightLaunch

  let failureCategory: IosFailureCategory
  if (xctest.isProgressPostTimeout) {
    failureCategory = 'driver-progress-timeout'
  }
  else if (input.scriptRequestedAtMs.length === 0 && input.launchEvents.length === 0 && !xctest.isLaunchTimeout) {
    failureCategory = 'script-fetch-timeout'
  }
  else if (isLaunchFailure) {
    const isRelaunch = launchAttempt > 1 || completedAttempts.size > 0 || relaunchCheckpointSeen || input.journeyNoteCount > 0
    failureCategory = isRelaunch ? 'relaunch-deadline' : 'initial-launch-deadline'
  }
  else {
    failureCategory = 'installed-journey-failure'
  }

  const activeLaunchStartMs = inFlightBefore?.timestampMs ?? lastBefore?.timestampMs ?? null
  const scriptToLaunchBeforeMs = diffMs(firstScriptRequestedAtMs, beforeEvents[0]?.timestampMs ?? null)
  const terminateToSpringBoardMs = diffMs(
    lastTerminate?.timestampMs ?? lifecycle.previousProcessExitAtMs,
    lifecycle.springBoardLaunchAtMs,
  )
  const springBoardToRunningBoardMs = diffMs(lifecycle.springBoardLaunchAtMs, lifecycle.runningBoardCreateAtMs)
  const runningBoardToAppScriptMs = diffMs(lifecycle.runningBoardCreateAtMs, lifecycle.appScriptStartedAtMs)
  const launchBeforeToAppScriptMs = diffMs(activeLaunchStartMs, lifecycle.appScriptStartedAtMs)
  const launchBeforeToFailureMs = diffMs(activeLaunchStartMs, failedAtMs)
  const appScriptAfterFailureMs = diffMs(failedAtMs, lifecycle.appScriptStartedAtMs)

  let bottleneckStage: IosLaunchBottleneckStage = 'none'
  if (failureCategory === 'driver-progress-timeout') {
    bottleneckStage = 'controller-progress-post'
  }
  else if (failureCategory === 'script-fetch-timeout') {
    bottleneckStage = 'before-script-fetch'
  }
  else if (failureCategory === 'initial-launch-deadline' || failureCategory === 'relaunch-deadline') {
    if (lifecycle.springBoardLaunchAtMs === null) {
      bottleneckStage = 'before-springboard'
    }
    else if (lifecycle.runningBoardCreateAtMs === null) {
      bottleneckStage = 'springboard-to-runningboard'
    }
    else if (lifecycle.appScriptStartedAtMs === null) {
      bottleneckStage = 'runningboard-to-app-script'
    }
    else {
      const candidates: Array<{ stage: IosLaunchBottleneckStage, ms: number }> = [
        { stage: 'springboard-to-runningboard', ms: Math.max(0, springBoardToRunningBoardMs ?? 0) },
        { stage: 'runningboard-to-app-script', ms: Math.max(0, runningBoardToAppScriptMs ?? 0) },
        {
          stage: 'app-script-to-xctest-idle',
          ms: appScriptAfterFailureMs !== null && appScriptAfterFailureMs < 0 ? Math.abs(appScriptAfterFailureMs) : 0,
        },
      ]
      candidates.sort((a, b) => b.ms - a.ms)
      bottleneckStage = candidates[0] && candidates[0].ms > 0 ? candidates[0].stage : 'app-script-to-xctest-idle'
    }
  }

  const clockOriginMs = firstScriptRequestedAtMs ?? activeLaunchStartMs ?? failedAtMs

  return {
    journey: input.journey,
    bundleId: input.bundleId,
    failureCategory,
    bottleneckStage,
    launchAttempt,
    completedLaunchCount: completedAttempts.size,
    inFlightLaunchAttempt: inFlightBefore?.attempt ?? null,
    clockOriginMs,
    failedAtMs,
    scriptRequestCount: input.scriptRequestedAtMs.length,
    firstScriptRequestedAtMs,
    noteRequestCount: input.noteRequestCount,
    noteTimings: input.noteTimings,
    journeyNoteCount: input.journeyNoteCount,
    screenshotRequestCount: input.screenshotRequestCount,
    execCheckpointCount: input.execCheckpoints.length,
    lastExecCheckpoint: input.execCheckpoints.at(-1)?.name ?? null,
    verifiedJourneys: [...input.verifiedJourneys],
    maxEventLoopDelayMs,
    maxJourneyDelayMs,
    eventLoopDelayCount: input.eventLoopDelays.length,
    peakEventLoopDelayAtMs,
    xctest,
    driverLaunchEvents: input.launchEvents,
    lifecycle,
    stagesMs: {
      scriptToLaunchBeforeMs,
      terminateToSpringBoardMs,
      springBoardToRunningBoardMs,
      runningBoardToAppScriptMs,
      launchBeforeToAppScriptMs,
      launchBeforeToFailureMs,
      appScriptAfterFailureMs,
    },
  }
}

export function formatLaunchDiagnosisSummary(diagnosis: IosLaunchDiagnosis): string {
  const parts = [
    `[ios-launch-diagnosis]`,
    `journey=${diagnosis.journey}`,
    `category=${diagnosis.failureCategory}`,
    `bottleneck=${diagnosis.bottleneckStage}`,
    `attempt=${diagnosis.launchAttempt}`,
    `completedLaunches=${diagnosis.completedLaunchCount}`,
    `journeyNotes=${diagnosis.journeyNoteCount}`,
    `maxJourneyDelayMs=${diagnosis.maxJourneyDelayMs ?? 'unknown'}`,
    `maxEventLoopDelayMs=${diagnosis.maxEventLoopDelayMs}`,
  ]
  if (diagnosis.stagesMs.springBoardToRunningBoardMs !== null)
    parts.push(`springBoardToRunningBoardMs=${diagnosis.stagesMs.springBoardToRunningBoardMs}`)
  if (diagnosis.stagesMs.appScriptAfterFailureMs !== null)
    parts.push(`appScriptAfterFailureMs=${diagnosis.stagesMs.appScriptAfterFailureMs}`)
  return parts.join(' ')
}
