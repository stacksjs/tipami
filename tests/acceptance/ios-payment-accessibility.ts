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
const framePattern = /\{\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\},\s*\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\}\}/
const identifierPattern = /, identifier: '([^']*)'/
const nativeIdPattern = /^native-[a-zA-Z0-9:._-]+$/
const scrollFailureAnchor = '            check(false, "scrollto \\(arg)")'
const scrollFailureMarker = 'scrollto-diag '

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
    if (webViewIndent === undefined)
      continue
    if (editableRoles.includes(role))
      editableRolesInWebViews[role] = (editableRolesInWebViews[role] ?? 0) + 1
    for (const attribute of line.matchAll(/, (label|identifier|placeholderValue|value): '([^']*)'/g)) {
      const name = attribute[1]!
      const value = attribute[2]!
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

  return {
    webViewCount,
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
