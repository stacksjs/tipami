import { readFileSync, writeFileSync } from 'node:fs'

const paymentLabels = [
  'Stripe test mode',
  'Setting up payment…',
  'Card number',
  'Expiration date',
  'Security code',
  'Pay in test mode',
  'Payment could not be verified. Try again.',
] as const

const fieldNames = {
  cardNumber: ['cardnumber', 'ccnumber'],
  expiration: ['expiration', 'expirationdate', 'expiry', 'ccexp', 'mmyy'],
  securityCode: ['securitycode', 'cvc', 'cvv', 'cccsc'],
  postalCode: ['zipcode', 'postalcode', 'billingpostalcode'],
}

const editableRoles = ['TextField', 'SecureTextField', 'TextView']
const safariErrorPatterns = {
  cannotOpenPage: /Safari can['’]t open the page/i,
  serverStoppedResponding: /server (?:where this page is located )?(?:is not|stopped) responding/i,
  serverNotFound: /server cannot be found/i,
  networkConnectionLost: /network connection was lost/i,
  timedOut: /request timed out/i,
  secureConnectionFailed: /secure connection to the server/i,
} as const

export type SafariErrorIndicators = Record<keyof typeof safariErrorPatterns, boolean>

export type HostedPaymentSurfaceState =
  | 'safari-server-error'
  | 'card-fields-ready'
  | 'card-fields-missing'
  | 'webview-loading-before-labels'
  | 'webview-empty-before-labels'
  | 'payment-shell-loading'
  | 'no-webview'

const framePattern = /\{\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\},\s*\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\}\}/
const identifierPattern = /, identifier: '([^']*)'/
const nativeIdPattern = /^native-[a-zA-Z0-9:._-]+$/
const scrollFailureAnchor = '            check(false, "scrollto \\(arg)")'
const scrollFailureMarker = 'scrollto-diag '
const systemConsentAnchor = [
  '        case "systemexpect":',
  '            let (text, seconds) = split(arg)',
  '            let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")',
  '            check(poll(seconds, { element(containing: text, in: springboard) }) != nil, "systemexpect \\(text)")',
].join('\n')
const systemConsentMarker = 'system-consent-diag '

const systemConsentHostBundleIds = [
  'com.apple.springboard',
  'org.tipami.app',
  'com.apple.SafariViewService',
  'com.apple.AuthenticationServicesCore',
  'com.apple.AuthenticationServicesUI',
  'com.apple.CoreAuthUI',
  'com.apple.UserNotificationsUI',
] as const

export type SystemConsentHostBundleId = (typeof systemConsentHostBundleIds)[number]
const allowedConsentHosts = new Set<string>(systemConsentHostBundleIds)

const systemConsentStates = [
  'unknown',
  'notRunning',
  'runningBackgroundSuspended',
  'runningBackground',
  'runningForeground',
] as const

export type SystemConsentProcessState = (typeof systemConsentStates)[number]
const allowedConsentStates = new Set<string>(systemConsentStates)

export interface SystemConsentHostProbe {
  state: SystemConsentProcessState
  alertCount: number
  textPresent: boolean
  continueExists: boolean
  continueHittable: boolean
}

export interface SystemConsentFailureDiagnostic {
  pollSeconds: number
  elapsedMs: number
  hosts: Partial<Record<SystemConsentHostBundleId, SystemConsentHostProbe>>
}

export interface AccessibilityRect {
  x: number
  y: number
  width: number
  height: number
  minY: number
  maxY: number
}

export interface ScheduleSlotNodeDiagnostic {
  identifier: string
  frame: AccessibilityRect | null
  selected: boolean
  enabled: boolean
  withinScrollBounds: boolean | null
  bottomOverflow: number | null
  clearanceAboveFooter: number | null
}

export interface ScheduleAccessibilityReport {
  sheetPresent: boolean
  targetIdentifier: string | null
  slotCount: number
  scrollBounds: AccessibilityRect | null
  footerBounds: AccessibilityRect | null
  saveButton: { frame: AccessibilityRect | null, enabled: boolean } | null
  targetRow: ScheduleSlotNodeDiagnostic | null
  lastRow: ScheduleSlotNodeDiagnostic | null
}

export interface ScrollFailureDiagnostic {
  identifier: string | null
  exists: boolean
  hittable: boolean
  frame: AccessibilityRect | null
  scrollIdentifier: string | null
  scrollBounds: AccessibilityRect | null
  footerBounds: AccessibilityRect | null
  viewport: AccessibilityRect | null
  withinScrollBounds: boolean | null
  bottomOverflow: number | null
  clearanceAboveFooter: number | null
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function makeRect(x: number, y: number, width: number, height: number): AccessibilityRect | null {
  if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0)
    return null
  return {
    x: round3(x),
    y: round3(y),
    width: round3(width),
    height: round3(height),
    minY: round3(y),
    maxY: round3(y + height),
  }
}

function parseFrameFromLine(line: string): AccessibilityRect | null {
  const match = framePattern.exec(line)
  if (!match)
    return null
  return makeRect(Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]))
}

function parseRectObject(value: unknown): AccessibilityRect | null {
  if (!value || typeof value !== 'object')
    return null
  const candidate = value as Record<string, unknown>
  if (typeof candidate.x !== 'number' || typeof candidate.y !== 'number'
    || typeof candidate.width !== 'number' || typeof candidate.height !== 'number') {
    return null
  }
  return makeRect(candidate.x, candidate.y, candidate.width, candidate.height)
}

function sanitizeNativeId(value: unknown): string | null {
  return typeof value === 'string' && nativeIdPattern.test(value) ? value : null
}

function isWithinBounds(target: AccessibilityRect | null, bounds: AccessibilityRect | null): boolean | null {
  if (!target || !bounds || target.width <= 0 || target.height <= 0 || bounds.width <= 0 || bounds.height <= 0)
    return null
  const covers = (lower: number, upper: number, otherLower: number, otherUpper: number) =>
    lower <= otherLower && upper >= otherUpper
  const targetMaxX = round3(target.x + target.width)
  const boundsMaxX = round3(bounds.x + bounds.width)
  return (covers(bounds.x, boundsMaxX, target.x, targetMaxX) || covers(target.x, targetMaxX, bounds.x, boundsMaxX))
    && (covers(bounds.minY, bounds.maxY, target.minY, target.maxY) || covers(target.minY, target.maxY, bounds.minY, bounds.maxY))
}

function computeRowGeometry(
  frame: AccessibilityRect | null,
  scrollBounds: AccessibilityRect | null,
  footerBounds: AccessibilityRect | null,
) {
  return {
    withinScrollBounds: isWithinBounds(frame, scrollBounds),
    bottomOverflow: frame && scrollBounds ? round3(frame.maxY - scrollBounds.maxY) : null,
    clearanceAboveFooter: frame && footerBounds ? round3(footerBounds.minY - frame.maxY) : null,
  }
}

/** Identify Apple's payment consent controls without returning their labels. */
export function reportPaymentConsent(snapshot: string) {
  let promptPresent = false
  let continueButtonPresent = false

  for (const line of snapshot.split('\n')) {
    const node = /^\s*(Alert|StaticText|Button),/.exec(line)
    if (!node)
      continue

    if (node[1] === 'Button' && /, label: 'Continue'(?=,|$)/.test(line))
      continueButtonPresent = true
    if (node[1] !== 'Button' && /, label: '[^'\n]*Wants to Use\s+[“"]tipami\.org[”"] to Sign In'(?=,|$)/.test(line))
      promptPresent = true
  }

  return { promptPresent, continueButtonPresent }
}

/** Report the WebKit subtree and known field names without returning any AX text or values. */
export function reportPaymentAccessibility(snapshot: string) {
  const labels: Record<string, boolean> = Object.fromEntries(paymentLabels.map(label => [label, false]))
  const fieldAttributes: Partial<Record<keyof typeof fieldNames, Set<string>>> = {}
  const editableRolesInWebViews: Record<string, number> = {}
  // Craft tapid resolves the first exact identifier in the app hierarchy.
  // Preserve candidate order, including native controls outside the web view.
  const closeTargets: Array<{ inWebView: boolean, button: boolean, frame: AccessibilityRect | null }> = []
  const trackingButtons: Array<{ enabled: boolean, frame: AccessibilityRect | null }> = []
  const paymentControls: Record<'pay' | 'done' | 'keyboard', AccessibilityRect | null> = { pay: null, done: null, keyboard: null }
  const outsideWebView = { progressIndicator: false, stopButton: false }
  const safariErrorIndicators: SafariErrorIndicators = {
    cannotOpenPage: false,
    serverStoppedResponding: false,
    serverNotFound: false,
    networkConnectionLost: false,
    timedOut: false,
    secureConnectionFailed: false,
  }
  let webViewCount = 0
  let webViewIndent: number | undefined

  for (const line of snapshot.split('\n')) {
    const node = /^(\s*)([a-zA-Z]+),/.exec(line)
    if (!node)
      continue
    const indent = node[1]!.length
    const role = node[2]!
    if (webViewIndent !== undefined && indent <= webViewIndent)
      webViewIndent = undefined
    if (role === 'WebView') {
      webViewCount++
      webViewIndent ??= indent
    }
    if (identifierPattern.exec(line)?.[1] === 'Close')
      closeTargets.push({ inWebView: webViewIndent !== undefined, button: role === 'Button', frame: parseFrameFromLine(line) })
    if (role === 'Button' && webViewIndent !== undefined && /, label: 'Pay in test mode'(?=,|$)/.test(line))
      paymentControls.pay ??= parseFrameFromLine(line)
    if (webViewIndent === undefined) {
      if (role === 'Button' && identifierPattern.exec(line)?.[1] === 'native-checkout-track-order')
        trackingButtons.push({ enabled: !/, Disabled(?=,|$)/.test(line), frame: parseFrameFromLine(line) })
      if (role === 'Keyboard')
        paymentControls.keyboard ??= parseFrameFromLine(line)
      if (role === 'Button' && /, label: 'Done'(?=,|$)/.test(line))
        paymentControls.done ??= parseFrameFromLine(line)
      if (role === 'ProgressIndicator')
        outsideWebView.progressIndicator = true
      if (role === 'Button' && /, label: 'Stop loading'(?=,|$)/i.test(line))
        outsideWebView.stopButton = true
      if (role === 'StaticText') {
        for (const attribute of line.matchAll(/, (label|value): '([^']*)'/g)) {
          const text = attribute[2]!
          for (const [key, pattern] of Object.entries(safariErrorPatterns) as Array<[keyof SafariErrorIndicators, RegExp]>) {
            if (pattern.test(text))
              safariErrorIndicators[key] = true
          }
        }
      }
      continue
    }
    if (editableRoles.includes(role))
      editableRolesInWebViews[role] = (editableRolesInWebViews[role] ?? 0) + 1
    for (const attribute of line.matchAll(/, (label|identifier|placeholderValue|value): '([^']*)'/g)) {
      const name = attribute[1]!
      const value = attribute[2]!
      if (name === 'label' || name === 'value') {
        for (const [key, pattern] of Object.entries(safariErrorPatterns) as Array<[keyof SafariErrorIndicators, RegExp]>) {
          if (pattern.test(value))
            safariErrorIndicators[key] = true
        }
      }
      if (name === 'label' && Object.hasOwn(labels, value))
        labels[value] = true
      if (!editableRoles.includes(role))
        continue
      const normalized = value.toLowerCase().replace(/[^a-z0-9]/g, '')
      for (const field of Object.keys(fieldNames) as (keyof typeof fieldNames)[]) {
        if (fieldNames[field].includes(normalized))
          (fieldAttributes[field] ??= new Set()).add(name)
      }
    }
  }

  const hasSafariError = Object.values(safariErrorIndicators).some(Boolean)
  const hasAnyPaymentLabel = Object.values(labels).some(Boolean)
  const hasCardField = Boolean(labels['Card number'] || fieldAttributes.cardNumber?.size)
  const surfaceState: HostedPaymentSurfaceState = hasSafariError
    ? 'safari-server-error'
    : labels['Stripe test mode'] && hasCardField
      ? 'card-fields-ready'
      : labels['Stripe test mode']
        ? 'card-fields-missing'
        : labels['Setting up payment…']
          ? 'payment-shell-loading'
          : webViewCount === 0
            ? 'no-webview'
            : !hasAnyPaymentLabel && (outsideWebView.progressIndicator || outsideWebView.stopButton)
              ? 'webview-loading-before-labels'
              : 'webview-empty-before-labels'

  return {
    webViewCount,
    surfaceState,
    safariErrorIndicators,
    closeTargets,
    paymentControls,
    trackingButtons,
    outsideWebView,
    labels,
    editableRolesInWebViews,
    fieldAttributes: Object.fromEntries(Object.entries(fieldAttributes).map(([field, attributes]) => [field, [...attributes].sort()])),
  }
}

/**
 * Report schedule sheet bounds and target slot geometry from an XCTest hierarchy
 * without retaining any delivery address, email, URL, or raw label text.
 */
export function reportScheduleAccessibility(snapshot: string, targetSlotId?: string): ScheduleAccessibilityReport {
  const targetIdentifier = sanitizeNativeId(targetSlotId)
  let sheetPresent = false
  let scrollBounds: AccessibilityRect | null = null
  let footerBounds: AccessibilityRect | null = null
  let saveButton: { frame: AccessibilityRect | null, enabled: boolean } | null = null
  const slotNodes: Array<{ identifier: string, frame: AccessibilityRect | null, selected: boolean, enabled: boolean }> = []

  for (const line of snapshot.split('\n')) {
    const idMatch = identifierPattern.exec(line)
    if (!idMatch)
      continue
    const identifier = sanitizeNativeId(idMatch[1])
    if (!identifier)
      continue
    const frame = parseFrameFromLine(line)
    const selected = /, Selected(?=,|$)/.test(line)
    const enabled = !/, Disabled(?=,|$)/.test(line)

    if (identifier === 'native-schedule-sheet') {
      sheetPresent = true
    }
    else if (identifier === 'native-schedule-slots') {
      sheetPresent = true
      scrollBounds = frame
    }
    else if (identifier === 'native-schedule-actions') {
      footerBounds = frame
    }
    else if (identifier === 'native-schedule-save') {
      saveButton = { frame, enabled }
    }
    else if (identifier.startsWith('native-schedule-slot-')) {
      slotNodes.push({ identifier, frame, selected, enabled })
    }
  }

  const effectiveFooterBounds = footerBounds ?? saveButton?.frame ?? null
  const decorate = (node: typeof slotNodes[number] | undefined): ScheduleSlotNodeDiagnostic | null => {
    if (!node)
      return null
    return {
      ...node,
      ...computeRowGeometry(node.frame, scrollBounds, effectiveFooterBounds),
    }
  }

  const targetNode = targetIdentifier
    ? slotNodes.find(node => node.identifier === targetIdentifier)
    : undefined

  return {
    sheetPresent,
    targetIdentifier,
    slotCount: slotNodes.length,
    scrollBounds,
    footerBounds: effectiveFooterBounds,
    saveButton,
    targetRow: decorate(targetNode),
    lastRow: decorate(slotNodes[slotNodes.length - 1]),
  }
}

/** Parse a redacted scroll-failure diagnostic emitted by the iOS simulator driver. */
export function parseScrollFailureDiagnostic(line: string): ScrollFailureDiagnostic | null {
  if (!line.startsWith(scrollFailureMarker))
    return null
  let raw: unknown
  try {
    raw = JSON.parse(line.slice(scrollFailureMarker.length))
  }
  catch {
    return null
  }
  if (!raw || typeof raw !== 'object')
    return null
  const record = raw as Record<string, unknown>
  const frame = parseRectObject(record.frame)
  const scrollBounds = parseRectObject(record.scrollBounds)
  const footerBounds = parseRectObject(record.footerBounds)
  const viewport = parseRectObject(record.viewport)
  return {
    identifier: sanitizeNativeId(record.identifier),
    exists: record.exists === true,
    hittable: record.hittable === true,
    frame,
    scrollIdentifier: sanitizeNativeId(record.scrollIdentifier),
    scrollBounds,
    footerBounds,
    viewport,
    ...computeRowGeometry(frame, scrollBounds, footerBounds),
  }
}

/**
 * Instrument a generated temporary DriverTests.swift so a failed `scrollto` logs
 * redacted row identifier, frame, scroll bounds, footer bounds, viewport, and
 * XCTest `isHittable` right before failing the assertion.
 */
export function instrumentScrollFailureDiagnostics(driverSourcePath: string): boolean {
  const source = readFileSync(driverSourcePath, 'utf8')
  if (source.includes(scrollFailureMarker))
    return true
  if (!source.includes(scrollFailureAnchor))
    return false

  const snippet = [
    '            do {',
    '                let diagTarget = element(containing: arg)',
    '                let diagExists = diagTarget?.exists ?? false',
    '                let diagHittable = diagTarget?.isHittable ?? false',
    '                let diagFrame = diagTarget?.frame ?? .null',
    '                let diagViewport = (try? app.snapshot()).flatMap { scrollViewport(in: $0)?.content } ?? .null',
    '                let scheduleScroll = identified("native-schedule-slots")',
    '                let diagScroll: XCUIElement? = scheduleScroll.exists',
    '                    ? scheduleScroll',
    '                    : app.scrollViews.allElementsBoundByIndex.first(where: { $0.exists && !$0.frame.isEmpty && !diagFrame.isNull && $0.frame.intersects(diagFrame) })',
    '                let diagScrollFrame = diagScroll?.frame ?? .null',
    '                let diagFooter = identified("native-schedule-actions")',
    '                let diagFooterFrame = diagFooter.exists ? diagFooter.frame : .null',
    '                func rectDict(_ rect: CGRect) -> [String: Double]? {',
    '                    guard !rect.isNull, !rect.isInfinite,',
    '                          [rect.minX, rect.minY, rect.width, rect.height].allSatisfy({ $0.isFinite }) else { return nil }',
    '                    return ["x": Double(rect.minX), "y": Double(rect.minY), "width": Double(rect.width), "height": Double(rect.height)]',
    '                }',
    '                let rawId = diagTarget?.identifier ?? ""',
    '                let safeId = rawId.hasPrefix("native-") ? rawId : (arg.hasPrefix("native-") ? arg : "")',
    '                let rawScrollId = diagScroll?.identifier ?? ""',
    '                let safeScrollId = rawScrollId.hasPrefix("native-") ? rawScrollId : ""',
    '                var payload: [String: Any] = [',
    '                    "identifier": safeId,',
    '                    "exists": diagExists,',
    '                    "hittable": diagHittable,',
    '                    "scrollIdentifier": safeScrollId,',
    '                ]',
    '                if let frame = rectDict(diagFrame) { payload["frame"] = frame }',
    '                if let scrollBounds = rectDict(diagScrollFrame) { payload["scrollBounds"] = scrollBounds }',
    '                if let footerBounds = rectDict(diagFooterFrame) { payload["footerBounds"] = footerBounds }',
    '                if let viewportBounds = rectDict(diagViewport) { payload["viewport"] = viewportBounds }',
    '                if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),',
    '                   let json = String(data: data, encoding: .utf8) {',
    '                    note("scrollto-diag \\(json)")',
    '                }',
    '            }',
    scrollFailureAnchor,
  ].join('\n')

  writeFileSync(driverSourcePath, source.replace(scrollFailureAnchor, snippet))
  return true
}

function parseNonNegativeInteger(value: unknown, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value))
    return null
  const rounded = Math.round(value)
  return rounded >= 0 && rounded <= max ? rounded : null
}

/**
 * Parse a redacted `systemexpect` failure diagnostic emitted by the iOS
 * simulator driver. Retains only allowlisted Apple/app bundle IDs, fixed
 * XCUIApplication states, counts, booleans, and millisecond timing.
 */
export function parseSystemConsentDiagnostic(line: string): SystemConsentFailureDiagnostic | null {
  if (!line.startsWith(systemConsentMarker))
    return null
  let raw: unknown
  try {
    raw = JSON.parse(line.slice(systemConsentMarker.length))
  }
  catch {
    return null
  }
  if (!raw || typeof raw !== 'object')
    return null
  const record = raw as Record<string, unknown>
  const pollSeconds = parseNonNegativeInteger(record.pollSeconds, 300)
  const elapsedMs = parseNonNegativeInteger(record.elapsedMs, 600_000)
  if (pollSeconds === null || elapsedMs === null)
    return null

  const hosts: Partial<Record<SystemConsentHostBundleId, SystemConsentHostProbe>> = {}
  const rawHosts = record.hosts
  if (rawHosts && typeof rawHosts === 'object') {
    for (const [bundleId, value] of Object.entries(rawHosts as Record<string, unknown>)) {
      if (!allowedConsentHosts.has(bundleId) || !value || typeof value !== 'object')
        continue
      const entry = value as Record<string, unknown>
      const state = typeof entry.state === 'string' && allowedConsentStates.has(entry.state)
        ? entry.state as SystemConsentProcessState
        : 'unknown'
      const alertCount = parseNonNegativeInteger(entry.alertCount, 100) ?? 0
      hosts[bundleId as SystemConsentHostBundleId] = {
        state,
        alertCount,
        textPresent: entry.textPresent === true,
        continueExists: entry.continueExists === true,
        continueHittable: entry.continueHittable === true,
      }
    }
  }

  return { pollSeconds, elapsedMs, hosts }
}

/**
 * Instrument a generated temporary DriverTests.swift so a failed `systemexpect`
 * captures a failure-time screenshot, SpringBoard hierarchy, and read-only
 * probes across candidate iOS consent host processes without relaxing the
 * original `systemexpect` assertion or timeout (#163).
 */
export function instrumentSystemConsentDiagnostics(driverSourcePath: string): boolean {
  const source = readFileSync(driverSourcePath, 'utf8')
  if (source.includes(systemConsentMarker))
    return true
  if (!source.includes(systemConsentAnchor))
    return false

  const replacement = [
    '        case "systemexpect":',
    '            let (text, seconds) = split(arg)',
    '            let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")',
    '            let consentPollStart = Date()',
    '            let consentFound = poll(seconds, { element(containing: text, in: springboard) }) != nil',
    '            if !consentFound {',
    '                post("/save?name=failed-system-consent.png", XCUIScreen.main.screenshot().pngRepresentation)',
    '                post("/save?name=failed-system-tree.txt", Data(springboard.debugDescription.utf8))',
    '                func stateName(_ state: XCUIApplication.State) -> String {',
    '                    switch state {',
    '                    case .notRunning: return "notRunning"',
    '                    case .runningBackgroundSuspended: return "runningBackgroundSuspended"',
    '                    case .runningBackground: return "runningBackground"',
    '                    case .runningForeground: return "runningForeground"',
    '                    default: return "unknown"',
    '                    }',
    '                }',
    '                let candidateHosts: [(String, XCUIApplication)] = [',
    '                    ("com.apple.springboard", springboard),',
    '                    ("org.tipami.app", app),',
    '                    ("com.apple.SafariViewService", XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")),',
    '                    ("com.apple.AuthenticationServicesCore", XCUIApplication(bundleIdentifier: "com.apple.AuthenticationServicesCore")),',
    '                    ("com.apple.AuthenticationServicesUI", XCUIApplication(bundleIdentifier: "com.apple.AuthenticationServicesUI")),',
    '                    ("com.apple.CoreAuthUI", XCUIApplication(bundleIdentifier: "com.apple.CoreAuthUI")),',
    '                    ("com.apple.UserNotificationsUI", XCUIApplication(bundleIdentifier: "com.apple.UserNotificationsUI")),',
    '                ]',
    '                var hostReports: [String: Any] = [:]',
    '                for (bundleId, host) in candidateHosts {',
    '                    let state = host.state',
    '                    let activeHost = state == .runningForeground || state == .runningBackground || state == .runningBackgroundSuspended',
    '                    var alertCount = 0',
    '                    var textPresent = false',
    '                    var continueExists = false',
    '                    var continueHittable = false',
    '                    if activeHost {',
    '                        alertCount = host.alerts.count',
    '                        textPresent = element(containing: text, in: host) != nil',
    '                        let cont = host.buttons["Continue"].firstMatch',
    '                        continueExists = cont.exists',
    '                        continueHittable = continueExists && cont.isHittable',
    '                    }',
    '                    hostReports[bundleId] = [',
    '                        "state": stateName(state),',
    '                        "alertCount": alertCount,',
    '                        "textPresent": textPresent,',
    '                        "continueExists": continueExists,',
    '                        "continueHittable": continueHittable,',
    '                    ]',
    '                }',
    '                let payload: [String: Any] = [',
    '                    "pollSeconds": Int(seconds.rounded()),',
    '                    "elapsedMs": Int(Date().timeIntervalSince(consentPollStart) * 1000.0),',
    '                    "hosts": hostReports,',
    '                ]',
    '                if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),',
    '                   let json = String(data: data, encoding: .utf8) {',
    '                    note("system-consent-diag \\(json)")',
    '                }',
    '            }',
    '            check(consentFound, "systemexpect \\(text)")',
  ].join('\n')

  writeFileSync(driverSourcePath, source.replace(systemConsentAnchor, replacement))
  return true
}
