import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'bun:test'
import {
  instrumentShareSheetDiagnostics,
  parseShareSheetAccessibility,
  parseShareSheetProcessDiagnostic,
} from '../acceptance/ios-share-sheet-diagnostics'

test('share sheet hierarchy diagnostic distinguishes pending group submit, empty remote container, and populated Copy in Tipami (#268)', () => {
  // Mode 1: guest-session / POST /api/groups still in flight when assertion failed (artifact 16870864132).
  const pendingTree = `
    Window (Main), 0x1, {{0.0, 0.0}, {402.0, 874.0}}
      ScrollView, 0x2, {{0.0, 0.0}, {402.0, 874.0}}, identifier: 'native-group-sheet'
        TextField, 0x3, {{32.0, 213.3}, {338.0, 48.0}}, identifier: 'native-group-name', value: 'Resume Host'
        Button, 0x4, {{32.0, 273.3}, {338.0, 52.0}}, identifier: 'native-group-submit', label: 'Start group order', Disabled
  `
  const pending = parseShareSheetAccessibility(pendingTree)
  expect(pending).toEqual({
    stage: 'group-sheet-pending',
    groupSheetOpen: true,
    groupSubmitDisabled: true,
    groupBannerPresent: false,
    activityListViewPresent: false,
    remoteContainerPresent: false,
    remoteContentViewPresent: false,
    activityCollectionPresent: false,
    copyNode: null,
  })
  expect(JSON.stringify(pending)).not.toContain('Resume Host')

  // Mode 2: ActivityListView + ShareSheet.RemoteContainerView attached before remote content loaded (artifact 16654646349).
  const emptyRemoteTree = `
    Window (Main), 0x1, {{0.0, 0.0}, {402.0, 874.0}}
      Other, 0x2, {{0.0, 0.0}, {402.0, 874.0}}, identifier: 'ActivityListView'
        Other, 0x3, {{0.0, 0.0}, {402.0, 874.0}}, identifier: 'ShareSheet.RemoteContainerView'
          Other, 0x4, {{0.0, 0.0}, {402.0, 874.0}}
  `
  const emptyRemote = parseShareSheetAccessibility(emptyRemoteTree)
  expect(emptyRemote).toEqual({
    stage: 'remote-container-empty',
    groupSheetOpen: false,
    groupSubmitDisabled: false,
    groupBannerPresent: false,
    activityListViewPresent: true,
    remoteContainerPresent: true,
    remoteContentViewPresent: false,
    activityCollectionPresent: false,
    copyNode: null,
  })

  // Mode 3: ShareSheet remote view bridged into org.tipami.app with Copy populated (artifact 16864014776).
  const populatedTree = `
    Window (Main), 0x1, {{0.0, 0.0}, {402.0, 874.0}}
      Other, 0x2, {{0.0, 0.0}, {402.0, 874.0}}, identifier: 'ShareSheet.RemoteContainerView'
        Other, 0x3, {{8.0, 489.3}, {386.0, 376.7}}, identifier: 'shareSheet.activity.contentView'
          CollectionView, 0x4, {{8.0, 489.3}, {386.0, 376.7}}, identifier: 'activityCollectionView'
            Cell, 0x5, {{29.1, 712.0}, {78.7, 132.8}}, identifier: 'actionGroupCell'
              StaticText, 0x6, {{29.1, 800.4}, {78.7, 13.8}}, identifier: 'cellTitleLabel', label: 'Copy'
  `
  const populated = parseShareSheetAccessibility(populatedTree)
  expect(populated).toEqual({
    stage: 'copy-present-in-app',
    groupSheetOpen: false,
    groupSubmitDisabled: false,
    groupBannerPresent: false,
    activityListViewPresent: false,
    remoteContainerPresent: true,
    remoteContentViewPresent: true,
    activityCollectionPresent: true,
    copyNode: {
      role: 'StaticText',
      identifier: 'cellTitleLabel',
      frame: { x: 29.1, y: 800.4, width: 78.7, height: 13.8 },
    },
  })
})

test('require group creation evidence and redact arbitrary identifiers on Copy', () => {
  expect(parseShareSheetAccessibility('Window (Main), 0x1').stage).toBe('unknown')
  expect(parseShareSheetAccessibility("Other, 0x1, identifier: 'native-group-banner'").stage).toBe('group-created-no-sheet')
  const snapshot = "StaticText, 0x2, identifier: 'private-group-code', label: 'Copy'"
  expect(parseShareSheetAccessibility(snapshot).copyNode?.identifier).toBeNull()
})

test('share sheet cross-process diagnostic identifies which accessibility process owns Copy (#268)', () => {
  const inApp = parseShareSheetProcessDiagnostic(`share-sheet-diag ${JSON.stringify({
    failedStep: 'expectexact Copy',
    app: { remoteContainerExists: true, remoteContentExists: true, copyExists: true, copyHittable: false, copyRole: 'StaticText' },
    springboard: { copyExists: false, copyHittable: false },
    sharingViewService: { state: 1, copyExists: false, copyHittable: false },
    uikitShareSheet: { state: 1, copyExists: false, copyHittable: false },
  })}`)
  expect(inApp?.ownerProcess).toBe('org.tipami.app')
  expect(inApp?.app.copyRole).toBe('StaticText')
  expect(inApp?.app.copyHittable).toBe(false)

  const inService = parseShareSheetProcessDiagnostic(`share-sheet-diag ${JSON.stringify({
    failedStep: 'expectexact Copy',
    app: { remoteContainerExists: true, remoteContentExists: false, copyExists: false, copyHittable: false, copyRole: 'none' },
    springboard: { copyExists: false, copyHittable: false },
    sharingViewService: { state: 4, copyExists: true, copyHittable: true },
    uikitShareSheet: { state: 1, copyExists: false, copyHittable: false },
  })}`)
  expect(inService?.ownerProcess).toBe('com.apple.SharingViewService')

  const absent = parseShareSheetProcessDiagnostic(`share-sheet-diag ${JSON.stringify({
    failedStep: 'expectid ShareSheet.RemoteContainerView',
    app: { remoteContainerExists: false, remoteContentExists: false, copyExists: false, copyHittable: false, copyRole: 'https://secret.example' },
    springboard: { copyExists: false, copyHittable: false },
    sharingViewService: { state: 1, copyExists: false, copyHittable: false },
    uikitShareSheet: { state: 1, copyExists: false, copyHittable: false },
  })}`)
  expect(absent?.ownerProcess).toBe('none')
  expect(absent?.app.copyRole).toBe('none')
  expect(JSON.stringify(absent)).not.toContain('secret.example')
})

test('share sheet diagnostics instrument DriverTests.swift.template idempotently without altering waits (#268)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tipami-share-diag-'))
  try {
    const templatePath = resolve(process.cwd(), 'node_modules/craft-native/dist/ios/templates/testing/DriverTests.swift.template')
    const driverPath = join(dir, 'DriverTests.swift')
    writeFileSync(driverPath, readFileSync(templatePath, 'utf8'))

    expect(instrumentShareSheetDiagnostics(driverPath)).toBe(true)
    const instrumented = readFileSync(driverPath, 'utf8')
    expect(instrumented).toContain('note("share-sheet-diag \\(json)")')
    expect(instrumented).toContain('com.apple.SharingViewService')
    expect(instrumented).toContain('com.apple.UIKit.ShareSheet')
    const original = readFileSync(templatePath, 'utf8')
    expect(instrumented.indexOf('failed-assertion-tree.txt')).toBeLessThan(instrumented.indexOf('share-sheet-diag '))
    expect(instrumented.slice(instrumented.indexOf('XCTAssertTrue(ok, what)')))
      .toBe(original.slice(original.indexOf('XCTAssertTrue(ok, what)')))

    expect(instrumentShareSheetDiagnostics(driverPath)).toBe(true)
    expect(readFileSync(driverPath, 'utf8')).toBe(instrumented)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
