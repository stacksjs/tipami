import { readFileSync, writeFileSync } from 'node:fs'

const framePattern = /\{\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\},\s*\{(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\}\}/
const identifierPattern = /, identifier: '([^']*)'/
const labelPattern = /, label: '([^']*)'/
const rolePattern = /^\s*([A-Za-z]+),/

const expectExactAnchor = '            check(poll(seconds, { exact(text) }) != nil, "expectexact \\(text)")'
const expectIdAnchor = '            check(identified(id).waitForExistence(timeout: seconds), "expectid \\(id)")'
const diagMarker = 'share-sheet-diag '

export interface ShareSheetRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ShareSheetCopyNode {
  role: string
  identifier: string | null
  frame: ShareSheetRect | null
}

export type ShareSheetAttachmentStage =
  | 'group-sheet-pending'
  | 'group-created-no-sheet'
  | 'remote-container-empty'
  | 'remote-content-without-copy'
  | 'copy-present-in-app'

export interface ShareSheetAccessibilityDiagnostic {
  stage: ShareSheetAttachmentStage
  groupSheetOpen: boolean
  groupSubmitDisabled: boolean
  groupBannerPresent: boolean
  activityListViewPresent: boolean
  remoteContainerPresent: boolean
  remoteContentViewPresent: boolean
  activityCollectionPresent: boolean
  copyNode: ShareSheetCopyNode | null
}

export type ShareSheetOwnerProcess =
  | 'org.tipami.app'
  | 'com.apple.springboard'
  | 'com.apple.SharingViewService'
  | 'com.apple.UIKit.ShareSheet'
  | 'none'

export interface ShareSheetProcessDiagnostic {
  failedStep: string
  ownerProcess: ShareSheetOwnerProcess
  app: {
    remoteContainerExists: boolean
    remoteContentExists: boolean
    copyExists: boolean
    copyHittable: boolean
    copyRole: string
  }
  springboard: {
    copyExists: boolean
    copyHittable: boolean
  }
  sharingViewService: {
    state: number
    copyExists: boolean
    copyHittable: boolean
  }
  uikitShareSheet: {
    state: number
    copyExists: boolean
    copyHittable: boolean
  }
}

export interface ShareSheetStageTiming {
  submitToGroupCreatedMs: number | null
  groupCreateMs: number | null
  submitToSheetAttachedMs: number | null
  groupCreatedToSheetAttachedMs: number | null
  sheetAttachedToCopyMs: number | null
  submitToCopyMs: number | null
  copyToTappedMs: number | null
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function parseFrame(line: string): ShareSheetRect | null {
  const match = framePattern.exec(line)
  if (!match)
    return null
  const x = Number(match[1])
  const y = Number(match[2])
  const width = Number(match[3])
  const height = Number(match[4])
  if (![x, y, width, height].every(Number.isFinite))
    return null
  return { x: round3(x), y: round3(y), width: round3(width), height: round3(height) }
}

/**
 * Inspect an XCTest accessibility hierarchy dump for the group-order share sheet
 * without retaining any user names, group codes, URLs, or arbitrary labels.
 */
export function parseShareSheetAccessibility(snapshot: string): ShareSheetAccessibilityDiagnostic {
  let groupSheetOpen = false
  let groupSubmitDisabled = false
  let groupBannerPresent = false
  let activityListViewPresent = false
  let remoteContainerPresent = false
  let remoteContentViewPresent = false
  let activityCollectionPresent = false
  let copyNode: ShareSheetCopyNode | null = null

  for (const line of snapshot.split('\n')) {
    const id = identifierPattern.exec(line)?.[1]
    const label = labelPattern.exec(line)?.[1]
    const role = rolePattern.exec(line)?.[1]

    if (id === 'native-group-sheet')
      groupSheetOpen = true
    else if (id === 'native-group-submit' && /, Disabled(?=,|$)/.test(line))
      groupSubmitDisabled = true
    else if (id === 'native-group-banner')
      groupBannerPresent = true
    else if (id === 'ActivityListView')
      activityListViewPresent = true
    else if (id === 'ShareSheet.RemoteContainerView')
      remoteContainerPresent = true
    else if (id === 'shareSheet.activity.contentView')
      remoteContentViewPresent = true
    else if (id === 'activityCollectionView')
      activityCollectionPresent = true

    if (!copyNode && label === 'Copy' && role) {
      const safeId = id && /^[a-zA-Z0-9._-]+$/.test(id) ? id : null
      copyNode = {
        role,
        identifier: safeId,
        frame: parseFrame(line),
      }
    }
  }

  let stage: ShareSheetAttachmentStage
  if (copyNode)
    stage = 'copy-present-in-app'
  else if (remoteContentViewPresent || activityCollectionPresent)
    stage = 'remote-content-without-copy'
  else if (remoteContainerPresent || activityListViewPresent)
    stage = 'remote-container-empty'
  else if (groupSheetOpen)
    stage = 'group-sheet-pending'
  else
    stage = 'group-created-no-sheet'

  return {
    stage,
    groupSheetOpen,
    groupSubmitDisabled,
    groupBannerPresent,
    activityListViewPresent,
    remoteContainerPresent,
    remoteContentViewPresent,
    activityCollectionPresent,
    copyNode,
  }
}

/** Parse a redacted cross-process share sheet diagnostic emitted by DriverTests.swift. */
export function parseShareSheetProcessDiagnostic(line: string): ShareSheetProcessDiagnostic | null {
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
  const appRecord = (record.app ?? {}) as Record<string, unknown>
  const sbRecord = (record.springboard ?? {}) as Record<string, unknown>
  const svsRecord = (record.sharingViewService ?? {}) as Record<string, unknown>
  const ussRecord = (record.uikitShareSheet ?? {}) as Record<string, unknown>

  const allowedSteps = new Set(['expectexact Copy', 'expectid ShareSheet.RemoteContainerView'])
  const failedStep = typeof record.failedStep === 'string' && allowedSteps.has(record.failedStep)
    ? record.failedStep
    : 'unknown'
  const allowedRoles = new Set(['Button', 'Link', 'StaticText', 'Cell', 'none'])
  const copyRole = typeof appRecord.copyRole === 'string' && allowedRoles.has(appRecord.copyRole)
    ? appRecord.copyRole
    : 'none'

  const app = {
    remoteContainerExists: appRecord.remoteContainerExists === true,
    remoteContentExists: appRecord.remoteContentExists === true,
    copyExists: appRecord.copyExists === true,
    copyHittable: appRecord.copyHittable === true,
    copyRole,
  }
  const springboard = {
    copyExists: sbRecord.copyExists === true,
    copyHittable: sbRecord.copyHittable === true,
  }
  const sharingViewService = {
    state: typeof svsRecord.state === 'number' && Number.isInteger(svsRecord.state) ? svsRecord.state : 0,
    copyExists: svsRecord.copyExists === true,
    copyHittable: svsRecord.copyHittable === true,
  }
  const uikitShareSheet = {
    state: typeof ussRecord.state === 'number' && Number.isInteger(ussRecord.state) ? ussRecord.state : 0,
    copyExists: ussRecord.copyExists === true,
    copyHittable: ussRecord.copyHittable === true,
  }

  let ownerProcess: ShareSheetOwnerProcess = 'none'
  if (app.copyExists)
    ownerProcess = 'org.tipami.app'
  else if (sharingViewService.copyExists)
    ownerProcess = 'com.apple.SharingViewService'
  else if (uikitShareSheet.copyExists)
    ownerProcess = 'com.apple.UIKit.ShareSheet'
  else if (springboard.copyExists)
    ownerProcess = 'com.apple.springboard'

  return {
    failedStep,
    ownerProcess,
    app,
    springboard,
    sharingViewService,
    uikitShareSheet,
  }
}

/**
 * Instrument a generated temporary DriverTests.swift so a failed
 * `expectexact Copy` or `expectid ShareSheet.RemoteContainerView` logs which
 * accessibility process owns `Copy` without altering any wait or assertion.
 */
export function instrumentShareSheetDiagnostics(driverSourcePath: string): boolean {
  const source = readFileSync(driverSourcePath, 'utf8')
  if (source.includes(diagMarker))
    return true
  if (!source.includes(expectExactAnchor) || !source.includes(expectIdAnchor))
    return false

  const emitBlock = (stepExpr: string) => [
    '                do {',
    '                    let copyPredicate = NSPredicate(format: "label == %@", "Copy")',
    '                    func probeCopy(in target: XCUIApplication) -> (exists: Bool, hittable: Bool, role: String) {',
    '                        let queries: [(String, XCUIElementQuery)] = [("Button", target.buttons), ("Link", target.links), ("StaticText", target.staticTexts), ("Cell", target.cells)]',
    '                        for (role, query) in queries {',
    '                            let match = query.matching(copyPredicate).firstMatch',
    '                            if match.exists { return (true, match.isHittable, role) }',
    '                        }',
    '                        return (false, false, "none")',
    '                    }',
    '                    let appCopy = probeCopy(in: app)',
    '                    let sb = XCUIApplication(bundleIdentifier: "com.apple.springboard")',
    '                    let sbCopy = probeCopy(in: sb)',
    '                    let svs = XCUIApplication(bundleIdentifier: "com.apple.SharingViewService")',
    '                    let svsActive = svs.state != .notRunning && svs.state != .unknown',
    '                    let svsCopy = svsActive ? probeCopy(in: svs) : (exists: false, hittable: false, role: "none")',
    '                    let uss = XCUIApplication(bundleIdentifier: "com.apple.UIKit.ShareSheet")',
    '                    let ussActive = uss.state != .notRunning && uss.state != .unknown',
    '                    let ussCopy = ussActive ? probeCopy(in: uss) : (exists: false, hittable: false, role: "none")',
    '                    let payload: [String: Any] = [',
    `                        "failedStep": ${stepExpr},`,
    '                        "app": [',
    '                            "remoteContainerExists": identified("ShareSheet.RemoteContainerView").exists,',
    '                            "remoteContentExists": identified("shareSheet.activity.contentView").exists,',
    '                            "copyExists": appCopy.exists,',
    '                            "copyHittable": appCopy.hittable,',
    '                            "copyRole": appCopy.role,',
    '                        ],',
    '                        "springboard": ["copyExists": sbCopy.exists, "copyHittable": sbCopy.hittable],',
    '                        "sharingViewService": ["state": Int(svs.state.rawValue), "copyExists": svsCopy.exists, "copyHittable": svsCopy.hittable],',
    '                        "uikitShareSheet": ["state": Int(uss.state.rawValue), "copyExists": ussCopy.exists, "copyHittable": ussCopy.hittable],',
    '                    ]',
    '                    if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),',
    '                       let json = String(data: data, encoding: .utf8) {',
    '                        note("share-sheet-diag \\(json)")',
    '                    }',
    '                }',
  ]

  const exactReplacement = [
    '            let exactMatch = poll(seconds, { exact(text) }) != nil',
    '            if !exactMatch && text == "Copy" {',
    ...emitBlock('"expectexact Copy"'),
    '            }',
    '            check(exactMatch, "expectexact \\(text)")',
  ].join('\n')

  const idReplacement = [
    '            let idFound = identified(id).waitForExistence(timeout: seconds)',
    '            if !idFound && id == "ShareSheet.RemoteContainerView" {',
    ...emitBlock('"expectid ShareSheet.RemoteContainerView"'),
    '            }',
    '            check(idFound, "expectid \\(id)")',
  ].join('\n')

  const updated = source
    .replace(expectExactAnchor, exactReplacement)
    .replace(expectIdAnchor, idReplacement)

  writeFileSync(driverSourcePath, updated)
  return true
}
