import { readFileSync, writeFileSync } from 'node:fs'

const framePattern = /\{\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\},\s*\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\}\}/
const identifierPattern = /, identifier: '([^']*)'/
const labelPattern = /, label: '([^']*)'/
const rolePattern = /^(\s*)([A-Za-z]+),/

const expectIdAnchor = '            check(identified(id).waitForExistence(timeout: seconds), "expectid \\(id)")'
const tapExactFailAnchor = '            else { check(false, "tapexact \\(arg): element not found") }'
const diagMarker = 'home-menu-diag '

export interface HomeMenuRect {
  x: number
  y: number
  width: number
  height: number
}

export type HomeMenuStage =
  | 'navigated-to-orders'
  | 'navigated-to-discover'
  | 'menu-open-target-focused'
  | 'menu-open-target-unfocused'
  | 'menu-open-target-missing'
  | 'menu-closed-still-home'
  | 'other'

export interface HomeMenuAccessibilityDiagnostic {
  stage: HomeMenuStage
  targetLabel: string
  homeScrollPresent: boolean
  ordersScrollPresent: boolean
  discoverScrollPresent: boolean
  homeRetryPresent: boolean
  leadingDockFrame: HomeMenuRect | null
  menuCollectionPresent: boolean
  menuItemCount: number
  targetMenuItem: {
    frame: HomeMenuRect | null
    cellFocused: boolean
    enabled: boolean
  } | null
}

export interface HomeMenuRuntimeDiagnostic {
  failedStep: string
  homeScrollExists: boolean
  ordersScrollExists: boolean
  homeRetryExists: boolean
  leadingDockExists: boolean
  leadingDockHittable: boolean
  leadingDockFrame: HomeMenuRect | null
  targetMenuButtonExists: boolean
  targetMenuButtonHittable: boolean
  targetMenuButtonFrame: HomeMenuRect | null
}

export interface HomeMenuStageTiming {
  homeToMenuTapMs: number | null
  menuTapToOrdersVisibleMs: number | null
  ordersVisibleToTapMs: number | null
  menuTapToOrdersTapMs: number | null
  ordersTapToOrdersScreenMs: number | null
  ordersScreenToDiscoverMs: number | null
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function makeRect(x: number, y: number, width: number, height: number): HomeMenuRect | null {
  if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0)
    return null
  return { x: round3(x), y: round3(y), width: round3(width), height: round3(height) }
}

function parseFrame(line: string): HomeMenuRect | null {
  const match = framePattern.exec(line)
  if (!match)
    return null
  return makeRect(Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]))
}

function parseRectObject(value: unknown): HomeMenuRect | null {
  if (!value || typeof value !== 'object')
    return null
  const candidate = value as Record<string, unknown>
  if (typeof candidate.x !== 'number' || typeof candidate.y !== 'number'
    || typeof candidate.width !== 'number' || typeof candidate.height !== 'number') {
    return null
  }
  return makeRect(candidate.x, candidate.y, candidate.width, candidate.height)
}

/**
 * Summarize the Home menu and Orders/Discover navigation state from an XCTest
 * accessibility tree without retaining user email, addresses, or arbitrary labels.
 */
export function parseHomeMenuAccessibility(snapshot: string, targetLabel = 'Orders'): HomeMenuAccessibilityDiagnostic {
  const safeTarget = /^[A-Za-z0-9 _.-]{1,40}$/.test(targetLabel) ? targetLabel : 'Orders'
  let homeScrollPresent = false
  let ordersScrollPresent = false
  let discoverScrollPresent = false
  let homeRetryPresent = false
  let leadingDockFrame: HomeMenuRect | null = null
  let menuCollectionPresent = false
  let menuItemCount = 0
  let targetMenuItem: HomeMenuAccessibilityDiagnostic['targetMenuItem'] = null

  let collectionIndent: number | undefined
  let cellIndent: number | undefined
  let cellFocused = false

  for (const line of snapshot.split('\n')) {
    const roleMatch = rolePattern.exec(line)
    if (!roleMatch)
      continue
    const indent = roleMatch[1]!.length
    const role = roleMatch[2]!
    const id = identifierPattern.exec(line)?.[1]
    const label = labelPattern.exec(line)?.[1]

    if (collectionIndent !== undefined && indent <= collectionIndent) {
      collectionIndent = undefined
      cellIndent = undefined
      cellFocused = false
    }
    if (cellIndent !== undefined && indent <= cellIndent) {
      cellIndent = undefined
      cellFocused = false
    }

    if (id === 'native-home-scroll')
      homeScrollPresent = true
    else if (id === 'native-orders-scroll')
      ordersScrollPresent = true
    else if (id === 'native-discover-scroll')
      discoverScrollPresent = true
    else if (id === 'native-home-retry')
      homeRetryPresent = true
    else if (id === 'craft-search-dock-leading')
      leadingDockFrame = parseFrame(line)

    if (role === 'CollectionView' && !id) {
      collectionIndent = indent
      menuCollectionPresent = true
    }
    else if (collectionIndent !== undefined && role === 'Cell') {
      cellIndent = indent
      cellFocused = /, Focused(?=,|$)/.test(line)
    }
    else if (cellIndent !== undefined && role === 'Button') {
      menuItemCount++
      if (label === safeTarget && !targetMenuItem) {
        targetMenuItem = {
          frame: parseFrame(line),
          cellFocused,
          enabled: !/, Disabled(?=,|$)/.test(line),
        }
      }
    }
  }

  let stage: HomeMenuStage
  if (discoverScrollPresent)
    stage = 'navigated-to-discover'
  else if (ordersScrollPresent)
    stage = 'navigated-to-orders'
  else if (homeScrollPresent && targetMenuItem?.cellFocused)
    stage = 'menu-open-target-focused'
  else if (homeScrollPresent && targetMenuItem)
    stage = 'menu-open-target-unfocused'
  else if (homeScrollPresent && menuCollectionPresent)
    stage = 'menu-open-target-missing'
  else if (homeScrollPresent)
    stage = 'menu-closed-still-home'
  else
    stage = 'other'

  return {
    stage,
    targetLabel: safeTarget,
    homeScrollPresent,
    ordersScrollPresent,
    discoverScrollPresent,
    homeRetryPresent,
    leadingDockFrame,
    menuCollectionPresent,
    menuItemCount,
    targetMenuItem,
  }
}

/** Parse a redacted runtime Home-menu diagnostic emitted by DriverTests.swift. */
export function parseHomeMenuRuntimeDiagnostic(line: string): HomeMenuRuntimeDiagnostic | null {
  if (!line.startsWith(diagMarker))
    return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line.slice(diagMarker.length))
  }
  catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object')
    return null
  const record = parsed as Record<string, unknown>
  const allowedSteps = new Set(['expectid native-orders-scroll', 'tapexact Orders'])
  const failedStep = typeof record.failedStep === 'string' && allowedSteps.has(record.failedStep)
    ? record.failedStep
    : 'unknown'

  return {
    failedStep,
    homeScrollExists: record.homeScrollExists === true,
    ordersScrollExists: record.ordersScrollExists === true,
    homeRetryExists: record.homeRetryExists === true,
    leadingDockExists: record.leadingDockExists === true,
    leadingDockHittable: record.leadingDockHittable === true,
    leadingDockFrame: parseRectObject(record.leadingDockFrame),
    targetMenuButtonExists: record.targetMenuButtonExists === true,
    targetMenuButtonHittable: record.targetMenuButtonHittable === true,
    targetMenuButtonFrame: parseRectObject(record.targetMenuButtonFrame),
  }
}

/**
 * Instrument a generated temporary DriverTests.swift so a failed cold-launch
 * Home-menu Orders navigation emits redacted element existence, frame, and
 * hittability right before failing, without changing any wait or assertion.
 */
export function instrumentHomeMenuDiagnostics(driverSourcePath: string): boolean {
  const source = readFileSync(driverSourcePath, 'utf8')
  if (source.includes(diagMarker))
    return true
  if (!source.includes(expectIdAnchor) || !source.includes(tapExactFailAnchor))
    return false

  const emitBlock = (stepExpr: string) => [
    '                do {',
    '                    func rectDict(_ rect: CGRect) -> [String: Double]? {',
    '                        guard !rect.isNull, !rect.isInfinite,',
    '                              [rect.minX, rect.minY, rect.width, rect.height].allSatisfy({ $0.isFinite }) else { return nil }',
    '                        return ["x": Double(rect.minX), "y": Double(rect.minY), "width": Double(rect.width), "height": Double(rect.height)]',
    '                    }',
    '                    let dock = identified("craft-search-dock-leading")',
    '                    let ordersButton = app.buttons.matching(NSPredicate(format: "label == %@", "Orders")).firstMatch',
    '                    var payload: [String: Any] = [',
    `                        "failedStep": ${stepExpr},`,
    '                        "homeScrollExists": identified("native-home-scroll").exists,',
    '                        "ordersScrollExists": identified("native-orders-scroll").exists,',
    '                        "homeRetryExists": identified("native-home-retry").exists,',
    '                        "leadingDockExists": dock.exists,',
    '                        "leadingDockHittable": dock.exists && dock.isHittable,',
    '                        "targetMenuButtonExists": ordersButton.exists,',
    '                        "targetMenuButtonHittable": ordersButton.exists && ordersButton.isHittable,',
    '                    ]',
    '                    if dock.exists, let frame = rectDict(dock.frame) { payload["leadingDockFrame"] = frame }',
    '                    if ordersButton.exists, let frame = rectDict(ordersButton.frame) { payload["targetMenuButtonFrame"] = frame }',
    '                    if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),',
    '                       let json = String(data: data, encoding: .utf8) {',
    '                        note("home-menu-diag \\(json)")',
    '                    }',
    '                }',
  ]

  const idReplacement = [
    '            let idFound = identified(id).waitForExistence(timeout: seconds)',
    '            if !idFound && id == "native-orders-scroll" {',
    ...emitBlock('"expectid native-orders-scroll"'),
    '            }',
    '            check(idFound, "expectid \\(id)")',
  ].join('\n')

  const tapExactReplacement = [
    '            else {',
    '                if arg == "Orders" {',
    ...emitBlock('"tapexact Orders"'),
    '                }',
    '                check(false, "tapexact \\(arg): element not found")',
    '            }',
  ].join('\n')

  const updated = source
    .replace(expectIdAnchor, idReplacement)
    .replace(tapExactFailAnchor, tapExactReplacement)

  writeFileSync(driverSourcePath, updated)
  return true
}
