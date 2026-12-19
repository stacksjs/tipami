import { describe, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IosNoteTiming } from '../acceptance/ios-launch-diagnostics'
import {
  acknowledgeIosNote,
  buildIosLaunchDiagnosis,
  formatLaunchDiagnosisSummary,
  instrumentLaunchDiagnostics,
  iosLifecycleLogPredicate,
  parseLaunchDiagnostic,
  parseSimulatorLifecycleLog,
  parseXcresultFailure,
} from '../acceptance/ios-launch-diagnostics'

const templatePath = join(
  process.cwd(),
  'node_modules/craft-native/dist/ios/templates/testing/DriverTests.swift.template',
)

describe('iOS launch deadline diagnostics (#212)', () => {
  test('instrumentLaunchDiagnostics wraps launch and terminate without changing app.launch() or assertions and is idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tipami-ios-launch-diag-'))
    try {
      const target = join(dir, 'DriverTests.swift')
      copyFileSync(templatePath, target)

      expect(instrumentLaunchDiagnostics(target)).toBe(true)
      const first = readFileSync(target, 'utf8')
      expect(first).toContain('if path == "/note"')
      expect(first).toContain('forHTTPHeaderField: "X-Tipami-Note-Started"')
      expect(first).toContain('DRIVER note-completion')
      expect(first).toContain('DRIVER note-wait')
      expect(first).toContain('wait(for: [done], timeout: 15)')
      expect(first).toContain('private var launchAttemptCount = 0')
      expect(first).toContain('let text = "launch-diag \\(json)"')
      expect(first).toContain('XCTWaiter().wait(for: [done], timeout: 3)')
      expect(first).toContain('override func record(_ issue: XCTIssue)')
      expect(first).toContain('super.record(issue)')
      expect(first).toContain('app.launch()')
      expect(first).toContain('app.terminate()')
      expect(first).toContain('case "expectid":')

      // Running a second time is a no-op.
      expect(instrumentLaunchDiagnostics(target)).toBe(true)
      expect(readFileSync(target, 'utf8')).toBe(first)

      // When swiftc is available (macOS), verify the generated Swift syntax parses cleanly.
      const substituted = first
        .replace('{{CONTROL_URL}}', '"http://127.0.0.1:12345"')
        .replace('{{BUNDLE_ID}}', '"org.tipami.app"')
        .replace('{{TABS}}', '["Home", "Discover"]')
        .replace('{{TAB_IDENTIFIERS}}', '[:]')
      const swiftCheckPath = join(dir, 'DriverTestsCheck.swift')
      writeFileSync(swiftCheckPath, substituted)
      if (process.platform === 'darwin') {
        const parse = Bun.spawnSync(['xcrun', 'swiftc', '-parse', swiftCheckPath])
        expect(parse.exitCode).toBe(0)
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('progress acknowledgements retain only timing and preserve failures', async () => {
    const started = Date.now() - 17_000
    const notes: IosNoteTiming[] = []
    const request = (timestamp: string) => new Request('http://localhost/note', {
      method: 'POST', headers: { 'X-Tipami-Note-Started': timestamp }, body: ' sensitive note ',
    })
    const response = await acknowledgeIosNote(request(String(started)), notes, (line, receivedAt) => {
      expect(line).toBe('sensitive note')
      expect(receivedAt - started).toBeGreaterThanOrEqual(17_000)
    })
    expect(await response.text()).toBe('ok')
    expect(notes[0]?.driverStartedAt).toBe(started)
    expect(notes[0]?.responseReadyMs).toBeGreaterThanOrEqual(notes[0]!.bodyReadMs!)
    await expect(acknowledgeIosNote(request('invalid timestamp'), notes, () => {
      throw new Error('failed checkpoint')
    })).rejects.toThrow('failed checkpoint')
    expect(notes[1]?.failedMs).toBeDefined()
    expect(notes[1]?.driverStartedAt).toBeUndefined()
    expect(JSON.stringify(notes)).not.toMatch(/sensitive|invalid|checkpoint/)
  })

  test('parseLaunchDiagnostic keeps only allowlisted fields and rejects malformed input', () => {
    const valid = parseLaunchDiagnostic(
      'launch-diag {"attempt":2,"phase":"after","priorState":"notRunning","afterState":"runningForeground","elapsedMs":1840,"timestampMs":1766000002000,"secret":"drop-me"}',
      1766000002010,
    )
    expect(valid).toEqual({
      attempt: 2,
      phase: 'after',
      priorState: 'notRunning',
      afterState: 'runningForeground',
      elapsedMs: 1840,
      timestampMs: 1766000002000,
      controllerReceivedAtMs: 1766000002010,
    })

    expect(parseLaunchDiagnostic('PASS expectid native-home-scroll')).toBeNull()
    expect(parseLaunchDiagnostic('launch-diag {bad json')).toBeNull()
    expect(parseLaunchDiagnostic('launch-diag {"attempt":1,"phase":"invalid","priorState":"notRunning","timestampMs":1000}')).toBeNull()
    expect(parseLaunchDiagnostic('launch-diag {"attempt":1,"phase":"before","priorState":"bogus","timestampMs":1000}')).toBeNull()
  })

  test('reads Foundation issue markers and separates the app from its runner and Live Activity (#212)', () => {
    const timeline = parseSimulatorLifecycleLog([
      '2026-12-19 22:43:11.649 Df runningboardd[4317:4f55] Process exited for org.tipami.app.driver.uitests.xctrunner',
      '2026-12-19 22:43:12.695 Df runningboardd[4317:4f55] Acquiring assertion targeting [app<org.tipami.app.driver.uitests.xctrunner((null))>:7639]',
      '2026-12-19 22:43:12.875 Df SpringBoard[4314:41a9] Received request to open "org.tipami.app" from testmanagerd:7356.',
      '2026-12-19 22:43:12.951 Df runningboardd[4317:55d3] Creating and launching job for: app<org.tipami.app((null))>',
      '2026-12-19 22:43:42.898 Df CraftDriverUITests-Runner[7639:6fbd] (Foundation) [tipami xctest] issue attempt=1',
      '2026-12-19 22:44:01.783 Df launchd_sim[4305:92a3] [pid/4378/org.tipami.app.liveactivity:] draining messages from org.tipami.app.liveactivity.xpc-session',
      '2026-12-19 22:44:03.228 Df Tipami[8034:92f8] (Foundation) [craft hybrid] app script __app is running',
    ].join('\n'), 'org.tipami.app', Date.parse('2026-12-19T22:43:12.830Z'), 1)
    expect(timeline.issueAtMs).toBe(Date.parse('2026-12-19T22:43:42.898Z'))
    expect(timeline.previousProcessExitAtMs).toBeNull()
    expect(timeline.runningBoardCreateAtMs).toBe(Date.parse('2026-12-19T22:43:12.951Z'))
    expect(timeline.launchdSpawnAtMs).toBeNull()
    expect(timeline.appScriptStartedAtMs).toBe(Date.parse('2026-12-19T22:44:03.228Z'))
  })

  test('parseSimulatorLifecycleLog extracts milestone timestamps scoped to the active launch window', () => {
    const log = [
      // First launch (earlier than relaunch window) + pre-launch chatter 4s before relaunch
      '2026-12-17 10:55:00.100 Df SpringBoard[100:1] Executing launch request for org.tipami.app',
      '2026-12-17 10:55:00.300 Df runningboardd[101:2] Creating process for org.tipami.app',
      '2026-12-17 10:55:01.000 Df Tipami[200:3] [craft hybrid] app script started',
      '2026-12-17 10:58:04.000 Df runningboardd[101:3] Acquiring assertion for org.tipami.app',
      // Relaunch sequence matching #212 buyer relaunch sample
      '2026-12-17 10:58:07.206 Df runningboardd[101:4] Process exited for org.tipami.app',
      '2026-12-17 10:58:08.368 Df SpringBoard[100:5] Sending launch request for org.tipami.app',
      '2026-12-17 10:58:44.802 Df runningboardd[101:6] Executing launch request creating new process org.tipami.app',
      '2026-12-17 10:58:48.398 Df launchd_sim[102:7] Process handshake arrived for org.tipami.app',
      '2026-12-17 10:58:51.200 Df Tipami[300:8] [craft hybrid] app script started',
      '2026-12-17 10:58:51.900 Df Tipami[300:9] [craft hybrid] nativeApp ready',
      '2026-12-17 10:58:52.400 Df Tipami[300:10] main run loop idle',
    ].join('\n')

    const relaunchWindowMs = Date.parse('2026-12-17T10:58:08.000Z')
    const timeline = parseSimulatorLifecycleLog(log, 'org.tipami.app', relaunchWindowMs)

    expect(timeline.previousProcessExitAtMs).toBe(Date.parse('2026-12-17T10:58:07.206Z'))
    expect(timeline.springBoardLaunchAtMs).toBe(Date.parse('2026-12-17T10:58:08.368Z'))
    expect(timeline.runningBoardCreateAtMs).toBe(Date.parse('2026-12-17T10:58:44.802Z'))
    expect(timeline.launchdSpawnAtMs).toBe(Date.parse('2026-12-17T10:58:48.398Z'))
    expect(timeline.appScriptStartedAtMs).toBe(Date.parse('2026-12-17T10:58:51.200Z'))
    expect(timeline.nativeAppReadyAtMs).toBe(Date.parse('2026-12-17T10:58:51.900Z'))
    expect(timeline.mainRunLoopIdleAtMs).toBe(Date.parse('2026-12-17T10:58:52.400Z'))
    expect(timeline.eventCounts).toEqual({
      springBoard: 1,
      runningBoard: 2,
      launchd: 1,
      appScript: 1,
      nativeApp: 1,
      idle: 1,
    })
    expect(iosLifecycleLogPredicate('org.tipami.app')).toContain('org.tipami.app')
  })

  test('parseXcresultFailure distinguishes launch timeouts, /note progress timeouts (#161), and journey assertions', () => {
    const launchSummary = JSON.stringify({
      result: 'Failed',
      testFailures: [{
        testName: 'testScript()',
        failureText: 'DriverTests.swift:542: Failed to launch org.tipami.app: Timed out while waiting for app launch',
      }],
    })
    expect(parseXcresultFailure(launchSummary)).toEqual({
      result: 'Failed',
      failureCount: 1,
      isLaunchTimeout: true,
      isProgressPostTimeout: false,
      failureKind: 'launch-timeout',
      lineNumber: 542,
      failedCommand: 'launch',
    })

    const progressSummary = JSON.stringify({
      result: 'Failed',
      testFailures: [{
        testName: 'testScript()',
        failureText: 'DriverTests.swift:117: Asynchronous wait failed: Exceeded timeout of 15 seconds, with unfulfilled expectations: "/note".',
      }],
    })
    expect(parseXcresultFailure(progressSummary)).toEqual({
      result: 'Failed',
      failureCount: 1,
      isLaunchTimeout: false,
      isProgressPostTimeout: true,
      failureKind: 'progress-post-timeout',
      lineNumber: 117,
      failedCommand: null,
    })

    const assertionSummary = JSON.stringify({
      result: 'Failed',
      testFailures: [{
        testName: 'testScript()',
        failureText: 'DriverTests.swift:130: XCTAssertTrue failed - expectid native-orders-scroll',
      }],
    })
    expect(parseXcresultFailure(assertionSummary)).toEqual({
      result: 'Failed',
      failureCount: 1,
      isLaunchTimeout: false,
      isProgressPostTimeout: false,
      failureKind: 'assertion-failure',
      lineNumber: 130,
      failedCommand: 'expectid',
    })
  })

  test('an iOS launch timeout ends at the XCTest issue, before result collection and process exit', () => {
    const started = Date.parse('2026-12-19T19:51:56.872Z')
    const issue = Date.parse('2026-12-19T19:52:31.091Z')
    const diagnosis = buildIosLaunchDiagnosis({
      journey: 'buyer',
      bundleId: 'org.tipami.app',
      scriptRequestedAtMs: [started - 51_302],
      launchEvents: [{ attempt: 2, phase: 'before', priorState: 'notRunning', timestampMs: started }],
      noteRequestCount: 41,
      journeyNoteCount: 37,
      screenshotRequestCount: 0,
      execCheckpoints: [],
      verifiedJourneys: [],
      eventLoopDelays: [{ observedAt: issue + 42_500, delayMs: 42_261 }],
      lifecycleLogText: [
        '2026-12-19 19:51:56.376 Df SpringBoard[1:2] Launch request for org.tipami.app',
        '2026-12-19 19:51:56.386 Df runningboardd[2:3] Creating process for org.tipami.app',
        '2026-12-19 19:52:29.000 Df CraftDriverUITests-Runner[4:5] [tipami xctest] issue attempt=1',
        '2026-12-19 19:52:31.091 Df CraftDriverUITests-Runner[4:5] [tipami xctest] issue attempt=2',
        '2026-12-19 19:52:34.007 Df Tipami[3:4] [craft hybrid] app script started',
        '2026-12-19 19:52:36.000 Df CraftDriverUITests-Runner[4:5] [tipami xctest] issue attempt=2',
      ].join('\n'),
      testSummaryJsonText: JSON.stringify({ result: 'Failed', testFailures: [{ failureText: 'Failed to launch org.tipami.app' }] }),
      failedAtMs: Date.parse('2026-12-19T19:53:15.865Z'),
    })
    expect(diagnosis.failedAtMs).toBe(issue)
    expect(diagnosis.stagesMs.appScriptAfterFailureMs).toBe(2916)
    expect(diagnosis.bottleneckStage).toBe('runningboard-to-app-script')
    expect(diagnosis.maxJourneyDelayMs).toBe(0)
    expect(diagnosis.maxEventLoopDelayMs).toBe(42_261)
  })

  test('buildIosLaunchDiagnosis separates initial launch deadlines, relaunch deadlines, #161 progress timeouts, script fetch timeouts, and installed journey failures', () => {
    const t0 = Date.parse('2026-12-17T16:33:58.000Z')

    // 1. Initial launch deadline where app script started 1.9s AFTER XCTest timed out.
    const initialDiagnosis = buildIosLaunchDiagnosis({
      journey: 'courier',
      bundleId: 'org.tipami.app',
      scriptRequestedAtMs: [t0],
      launchEvents: [{ attempt: 1, phase: 'before', priorState: 'notRunning', timestampMs: t0 + 1_000 }],
      noteRequestCount: 1,
      journeyNoteCount: 0,
      screenshotRequestCount: 0,
      execCheckpoints: [],
      verifiedJourneys: [],
      eventLoopDelays: [{ observedAt: t0 + 25_000, delayMs: 64_202 }],
      lifecycleLogText: [
        '2026-12-17 16:33:59.500 Df SpringBoard[100:1] Launch request for org.tipami.app',
        '2026-12-17 16:34:02.000 Df runningboardd[101:2] Creating process for org.tipami.app',
        '2026-12-17 16:34:45.366 Df Tipami[200:3] [craft hybrid] app script started',
      ].join('\n'),
      testSummaryJsonText: JSON.stringify({
        result: 'Failed',
        testFailures: [{ failureText: 'DriverTests.swift:542: Failed to launch org.tipami.app' }],
      }),
      failedAtMs: Date.parse('2026-12-17T16:34:43.491Z'),
    })
    expect(initialDiagnosis.failureCategory).toBe('initial-launch-deadline')
    expect(initialDiagnosis.bottleneckStage).toBe('runningboard-to-app-script')
    expect(initialDiagnosis.launchAttempt).toBe(1)
    expect(initialDiagnosis.inFlightLaunchAttempt).toBe(1)
    expect(initialDiagnosis.maxEventLoopDelayMs).toBe(64_202)
    expect(initialDiagnosis.stagesMs.appScriptAfterFailureMs).toBe(1_875)
    expect(formatLaunchDiagnosisSummary(initialDiagnosis)).toContain('category=initial-launch-deadline')

    // 2. Relaunch deadline (German courier / buyer relaunch with 36.4s SpringBoard -> RunningBoard delay).
    const r0 = Date.parse('2026-12-17T10:57:00.000Z')
    const relaunchDiagnosis = buildIosLaunchDiagnosis({
      journey: 'courier',
      bundleId: 'org.tipami.app',
      scriptRequestedAtMs: [r0],
      launchEvents: [
        { attempt: 1, phase: 'before', priorState: 'notRunning', timestampMs: r0 + 500 },
        { attempt: 1, phase: 'after', priorState: 'notRunning', afterState: 'runningForeground', elapsedMs: 2_000, timestampMs: r0 + 2_500 },
        { attempt: 1, phase: 'terminate', priorState: 'runningForeground', afterState: 'notRunning', timestampMs: Date.parse('2026-12-17T10:58:07.206Z') },
        { attempt: 2, phase: 'before', priorState: 'notRunning', timestampMs: Date.parse('2026-12-17T10:58:08.000Z') },
      ],
      noteRequestCount: 21,
      journeyNoteCount: 17,
      screenshotRequestCount: 0,
      execCheckpoints: [{ name: 'courier-relaunch', receivedAt: Date.parse('2026-12-17T10:58:07.000Z') }],
      verifiedJourneys: [],
      eventLoopDelays: [{ observedAt: Date.parse('2026-12-17T10:58:30.000Z'), delayMs: 47_294 }],
      lifecycleLogText: [
        '2026-12-17 10:58:07.206 Df runningboardd[101:4] Process exited for org.tipami.app',
        '2026-12-17 10:58:08.368 Df SpringBoard[100:5] Sending launch request for org.tipami.app',
        '2026-12-17 10:58:44.802 Df runningboardd[101:6] Executing launch request creating new process org.tipami.app',
        '2026-12-17 10:58:48.398 Df launchd_sim[102:7] Process handshake arrived for org.tipami.app',
        '2026-12-17 10:58:49.500 Df Tipami[300:8] [craft hybrid] app script started',
      ].join('\n'),
      testSummaryJsonText: JSON.stringify({
        result: 'Failed',
        testFailures: [{ failureText: 'DriverTests.swift:542: Failed to launch org.tipami.app' }],
      }),
      failedAtMs: Date.parse('2026-12-17T10:58:49.400Z'),
    })
    expect(relaunchDiagnosis.failureCategory).toBe('relaunch-deadline')
    expect(relaunchDiagnosis.bottleneckStage).toBe('springboard-to-runningboard')
    expect(relaunchDiagnosis.launchAttempt).toBe(2)
    expect(relaunchDiagnosis.completedLaunchCount).toBe(1)
    expect(relaunchDiagnosis.stagesMs.springBoardToRunningBoardMs).toBe(36_434)
    expect(relaunchDiagnosis.lastExecCheckpoint).toBe('courier-relaunch')

    // 3. Progress post timeout (#161) is NOT misclassified as a launch deadline.
    const progressDiagnosis = buildIosLaunchDiagnosis({
      journey: 'community',
      bundleId: 'org.tipami.app',
      scriptRequestedAtMs: [t0],
      launchEvents: [
        { attempt: 1, phase: 'before', priorState: 'notRunning', timestampMs: t0 + 500 },
        { attempt: 1, phase: 'after', priorState: 'notRunning', afterState: 'runningForeground', elapsedMs: 1_500, timestampMs: t0 + 2_000 },
      ],
      noteRequestCount: 12,
      journeyNoteCount: 10,
      screenshotRequestCount: 1,
      execCheckpoints: [],
      verifiedJourneys: [],
      eventLoopDelays: [
        { observedAt: t0 - 500, delayMs: 60_000 },
        { observedAt: t0 + 11_000, delayMs: 17_000 },
        { observedAt: t0 + 45_000, delayMs: 18_000 },
        { observedAt: t0 + 90_000, delayMs: 35_000 },
      ],
      testSummaryJsonText: JSON.stringify({
        result: 'Failed',
        testFailures: [{ failureText: 'DriverTests.swift:117: Asynchronous wait failed: Exceeded timeout of 15 seconds, with unfulfilled expectations: "/note".' }],
      }),
      failedAtMs: t0 + 40_000,
    })
    expect(progressDiagnosis.maxJourneyDelayMs).toBe(13_000)
    expect(progressDiagnosis.maxEventLoopDelayMs).toBe(60_000)
    expect(progressDiagnosis.failureCategory).toBe('driver-progress-timeout')
    expect(progressDiagnosis.bottleneckStage).toBe('controller-progress-post')

    // 4. Script fetch timeout when XCTest never even reached /script.
    const scriptTimeoutDiagnosis = buildIosLaunchDiagnosis({
      journey: 'offline',
      bundleId: 'org.tipami.app',
      scriptRequestedAtMs: [],
      launchEvents: [],
      noteRequestCount: 0,
      journeyNoteCount: 0,
      screenshotRequestCount: 0,
      execCheckpoints: [],
      verifiedJourneys: [],
      eventLoopDelays: [],
      failedAtMs: t0 + 60_000,
    })
    expect(scriptTimeoutDiagnosis.maxJourneyDelayMs).toBeNull()
    expect(scriptTimeoutDiagnosis.failureCategory).toBe('script-fetch-timeout')
    expect(scriptTimeoutDiagnosis.bottleneckStage).toBe('before-script-fetch')

    // 5. Normal installed journey assertion failure after clean app launch.
    const journeyDiagnosis = buildIosLaunchDiagnosis({
      journey: 'buyer',
      bundleId: 'org.tipami.app',
      scriptRequestedAtMs: [t0],
      launchEvents: [
        { attempt: 1, phase: 'before', priorState: 'notRunning', timestampMs: t0 + 500 },
        { attempt: 1, phase: 'after', priorState: 'notRunning', afterState: 'runningForeground', elapsedMs: 1_600, timestampMs: t0 + 2_100 },
      ],
      noteRequestCount: 25,
      journeyNoteCount: 23,
      screenshotRequestCount: 2,
      execCheckpoints: [{ name: 'verify-discover', receivedAt: t0 + 15_000 }],
      verifiedJourneys: ['verify-discover'],
      eventLoopDelays: [],
      testSummaryJsonText: JSON.stringify({
        result: 'Failed',
        testFailures: [{ failureText: 'DriverTests.swift:130: XCTAssertTrue failed - expectid native-orders-scroll' }],
      }),
      failedAtMs: t0 + 50_000,
    })
    expect(journeyDiagnosis.failureCategory).toBe('installed-journey-failure')
    expect(journeyDiagnosis.bottleneckStage).toBe('none')
    expect(journeyDiagnosis.xctest.failedCommand).toBe('expectid')
  })
})
