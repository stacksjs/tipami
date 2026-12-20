import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'bun:test'
import {
  instrumentScrollFailureDiagnostics,
  instrumentSystemConsentDiagnostics,
  parseScrollFailureDiagnostic,
  parseSystemConsentDiagnostic,
  reportPaymentAccessibility,
  reportPaymentConsent,
  reportScheduleAccessibility,
} from '../acceptance/ios-payment-accessibility'

test('iOS payment diagnostics report only the consent prompt and button in the inspected hierarchy', () => {
  const report = reportPaymentConsent(`
    Alert, 0x1
      StaticText, 0x2, label: '“Tipami” Wants to Use “tipami.org” to Sign In'
      Button, 0x3, label: 'Continue', value: 'private-session-value'
  `)
  expect(report).toEqual({ promptPresent: true, continueButtonPresent: true })
  expect(JSON.stringify(report)).not.toContain('private-session-value')
  expect(reportPaymentConsent(`
    Alert, 0x1, label: '“Tipami” Wants to Use “another.example” to Sign In'
      StaticText, 0x2, label: 'Continue'
  `)).toEqual({ promptPresent: false, continueButtonPresent: false })
})

test('iOS payment diagnostics distinguish exposed Stripe inputs from the surrounding checkout', () => {
  const report = reportPaymentAccessibility(`
    Other, 0x1, identifier: 'tipami-state', value: 'private-session-value'
      TextField, 0x2, label: 'Card number', value: 'sensitive outside field'
      WebView, 0x3, value: 'https://tipami.org/payment/native?attempt=private'
        StaticText, 0x4, label: 'Stripe test mode'
        StaticText, 0x5, label: 'Card number'
        WebView, 0x6
          TextField, 0x7, identifier: 'cc-number', value: '4111111111111111'
          TextField, 0x8, placeholderValue: 'MM / YY'
          SecureTextField, 0x9, label: 'Security code', value: '123'
        Button, 0x10, label: 'Pay in test mode'
      TextField, 0x10, label: 'ZIP code'
  `)

  expect(report.webViewCount).toBe(2)
  expect(report.editableRolesInWebViews).toEqual({ TextField: 2, SecureTextField: 1 })
  expect(report.fieldAttributes).toEqual({ cardNumber: ['identifier'], expiration: ['placeholderValue'], securityCode: ['label'] })
  expect(report.labels['Pay in test mode']).toBe(true)
  const serialized = JSON.stringify(report)
  for (const secret of ['private-session-value', 'sensitive outside field', 'attempt=private', '4111111111111111', '0x8'])
    expect(serialized).not.toContain(secret)
})

test('payment dismissal reports exact Close identifiers in tree order without exposing browser content', () => {
  const report = reportPaymentAccessibility(`
    Window (Main), 0x0
      Button, 0x1, {{12, 56}, {44, 44}}, identifier: 'Close', label: 'Dismiss sheet'
      Button, 0x2, label: 'Close'
      WebView, 0x3, value: 'https://tipami.org/payment/native#private'
        WebView, 0x4
          Button, 0x5, {{280, 300}, {36, 36}}, identifier: 'Close', value: 'secret'
        Other, 0x6, identifier: 'Close', label: 'private widget'
      Button, 0x7, identifier: 'CloseOrder'
      Button, 0x8, identifier: 'Close', label: 'secret'
  `)
  expect(report.closeTargets).toEqual([
    { inWebView: false, button: true, frame: { x: 12, y: 56, width: 44, height: 44, minY: 56, maxY: 100 } },
    { inWebView: true, button: true, frame: { x: 280, y: 300, width: 36, height: 36, minY: 300, maxY: 336 } },
    { inWebView: true, button: false, frame: null },
    { inWebView: false, button: true, frame: null },
  ])
  expect(JSON.stringify(report)).not.toMatch(/private|secret|Dismiss sheet|0x5/)
  expect(reportPaymentAccessibility('Button, 0x1, label: \'Close\'').closeTargets).toEqual([])
})

test('browser loading indicators stay distinct from payment form progress', () => {
  const report = reportPaymentAccessibility(`
    Other, 0x0
      ProgressIndicator, 0x1, label: 'https://tipami.org/payment/native#private'
      WebView, 0x2
        ProgressIndicator, 0x3, value: 'secret'
      Button, 0x4, label: 'Stop loading'
  `)
  expect(report.outsideWebView).toEqual({ progressIndicator: true, stopButton: true })
  expect(JSON.stringify(report)).not.toMatch(/private|secret/)
  expect(reportPaymentAccessibility(`
    WebView, 0x2
      ProgressIndicator, 0x3
      Button, 0x4, label: 'Stop loading'
  `).outsideWebView).toEqual({ progressIndicator: false, stopButton: false })
})

test('iOS payment diagnostics can represent a rendered checkout whose editable fields are missing', () => {
  const report = reportPaymentAccessibility(`
    WebView, 0x1
      StaticText, 0x2, label: 'Stripe test mode'
      Other, 0x3, label: 'Secure payment input frame'
      Button, 0x4, label: 'Pay in test mode'
  `)

  expect(report.webViewCount).toBe(1)
  expect(report.labels['Stripe test mode']).toBe(true)
  expect(report.labels['Card number']).toBe(false)
  expect(report.editableRolesInWebViews).toEqual({})
  expect(report.fieldAttributes).toEqual({})
})

test('iOS schedule diagnostics capture target row identifier, frame, scroll bounds, and footer clearance without leaking address or credentials', () => {
  const targetId = 'native-schedule-slot-2026-12-15T21:45:00.000Z'
  const flushTree = `
    Window (Main), 0x1, {{0.0, 0.0}, {393.0, 852.0}}
      Other, 0x2, {{0.0, 98.0}, {393.0, 610.0}}, identifier: 'native-schedule-sheet'
        StaticText, 0x3, {{16.0, 114.0}, {361.0, 24.0}}, label: 'Neumarkt 10, Wuppertal'
        ScrollView, 0x4, {{16.0, 204.7}, {361.0, 503.3}}, identifier: 'native-schedule-slots'
          Button, 0x5, {{16.0, 615.3}, {361.0, 46.3}}, identifier: 'native-schedule-slot-2026-12-15T21:30:00.000Z', label: '10:30 PM GMT+1'
          Button, 0x6, {{16.0, 661.7}, {361.0, 46.6}}, identifier: '${targetId}', label: '10:45 PM GMT+1'
      Other, 0x7, {{0.0, 708.0}, {393.0, 144.0}}, identifier: 'native-schedule-actions'
        Button, 0x8, {{16.0, 720.0}, {176.5, 48.0}}, identifier: 'native-schedule-cancel', label: 'Cancel'
        Button, 0x9, {{200.5, 720.0}, {176.5, 52.0}}, identifier: 'native-schedule-save', label: 'Schedule', Disabled
  `

  const flushReport = reportScheduleAccessibility(flushTree, targetId)
  expect(flushReport.sheetPresent).toBe(true)
  expect(flushReport.slotCount).toBe(2)
  expect(flushReport.scrollBounds).toEqual({ x: 16, y: 204.7, width: 361, height: 503.3, minY: 204.7, maxY: 708 })
  expect(flushReport.footerBounds).toEqual({ x: 0, y: 708, width: 393, height: 144, minY: 708, maxY: 852 })
  expect(flushReport.saveButton).toEqual({
    frame: { x: 200.5, y: 720, width: 176.5, height: 52, minY: 720, maxY: 772 },
    enabled: false,
  })
  expect(flushReport.targetRow).toEqual({
    identifier: targetId,
    frame: { x: 16, y: 661.7, width: 361, height: 46.6, minY: 661.7, maxY: 708.3 },
    selected: false,
    enabled: true,
    withinScrollBounds: false,
    bottomOverflow: 0.3,
    clearanceAboveFooter: -0.3,
  })
  expect(flushReport.lastRow).toEqual(flushReport.targetRow)
  expect(JSON.stringify(flushReport)).not.toContain('Neumarkt')
  expect(JSON.stringify(flushReport)).not.toContain('Wuppertal')

  const clearedTree = `
    Window (Main), 0x1, {{0.0, 0.0}, {393.0, 852.0}}
      Other, 0x2, {{0.0, 98.0}, {393.0, 610.0}}, identifier: 'native-schedule-sheet'
        ScrollView, 0x4, {{16.0, 204.7}, {361.0, 503.3}}, identifier: 'native-schedule-slots'
          Button, 0x6, {{16.0, 629.7}, {361.0, 46.3}}, identifier: '${targetId}', label: '10:45 PM GMT+1', Selected
      Other, 0x7, {{0.0, 708.0}, {393.0, 144.0}}, identifier: 'native-schedule-actions'
        Button, 0x9, {{200.5, 720.0}, {176.5, 52.0}}, identifier: 'native-schedule-save', label: 'Schedule'
  `
  const clearedReport = reportScheduleAccessibility(clearedTree, targetId)
  expect(clearedReport.targetRow).toMatchObject({
    identifier: targetId,
    selected: true,
    enabled: true,
    withinScrollBounds: true,
    bottomOverflow: -32,
    clearanceAboveFooter: 32,
  })
  expect(clearedReport.saveButton?.enabled).toBe(true)
})

test('scrollto failure diagnostic parser captures hittability and bounds while redacting non-native strings', () => {
  const parsed = parseScrollFailureDiagnostic(`scrollto-diag ${JSON.stringify({
    identifier: 'native-schedule-slot-2026-12-15T21:45:00.000Z',
    exists: true,
    hittable: true,
    frame: { x: 16, y: 661.7, width: 361, height: 46.6 },
    scrollIdentifier: 'native-schedule-slots',
    scrollBounds: { x: 16, y: 204.7, width: 361, height: 503.3 },
    footerBounds: { x: 0, y: 708, width: 393, height: 144 },
    viewport: { x: 0, y: 98, width: 393, height: 754 },
  })}`)

  expect(parsed).toEqual({
    identifier: 'native-schedule-slot-2026-12-15T21:45:00.000Z',
    exists: true,
    hittable: true,
    frame: { x: 16, y: 661.7, width: 361, height: 46.6, minY: 661.7, maxY: 708.3 },
    scrollIdentifier: 'native-schedule-slots',
    scrollBounds: { x: 16, y: 204.7, width: 361, height: 503.3, minY: 204.7, maxY: 708 },
    footerBounds: { x: 0, y: 708, width: 393, height: 144, minY: 708, maxY: 852 },
    viewport: { x: 0, y: 98, width: 393, height: 754, minY: 98, maxY: 852 },
    withinScrollBounds: false,
    bottomOverflow: 0.3,
    clearanceAboveFooter: -0.3,
  })

  const redacted = parseScrollFailureDiagnostic(`scrollto-diag ${JSON.stringify({
    identifier: 'Neumarkt 10, Wuppertal',
    exists: true,
    hittable: false,
    scrollIdentifier: 'https://tipami.org/secret?token=abc',
  })}`)
  expect(redacted?.identifier).toBeNull()
  expect(redacted?.scrollIdentifier).toBeNull()
  expect(redacted?.hittable).toBe(false)
})

test('scroll failure diagnostics instrument the generated DriverTests.swift template idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tipami-driver-diag-'))
  try {
    const templatePath = resolve(process.cwd(), 'node_modules/craft-native/dist/ios/templates/testing/DriverTests.swift.template')
    const driverPath = join(dir, 'DriverTests.swift')
    writeFileSync(driverPath, readFileSync(templatePath, 'utf8'))

    expect(instrumentScrollFailureDiagnostics(driverPath)).toBe(true)
    const instrumented = readFileSync(driverPath, 'utf8')
    expect(instrumented).toContain('note("scrollto-diag \\(json)")')
    expect(instrumented).toContain('diagTarget?.isHittable')
    expect(instrumented).toContain('check(false, "scrollto \\(arg)")')

    expect(instrumentScrollFailureDiagnostics(driverPath)).toBe(true)
    expect(readFileSync(driverPath, 'utf8')).toBe(instrumented)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('system consent failure diagnostic parser allowlists host probes and drops unexpected keys or secrets', () => {
  const parsed = parseSystemConsentDiagnostic(`system-consent-diag ${JSON.stringify({
    pollSeconds: 25,
    elapsedMs: 25140,
    secretToken: 'should-be-dropped',
    hosts: {
      'com.apple.springboard': {
        state: 'runningBackground',
        alertCount: 0,
        textPresent: false,
        continueExists: false,
        continueHittable: false,
      },
      'com.apple.SafariViewService': {
        state: 'runningForeground',
        alertCount: 1,
        textPresent: true,
        continueExists: true,
        continueHittable: true,
        rawLabel: 'https://tipami.org/secret?attempt=123',
      },
      'com.evil.unlisted': {
        state: 'runningForeground',
        alertCount: 1,
        textPresent: true,
        continueExists: true,
        continueHittable: true,
      },
    },
  })}`)

  expect(parsed).toEqual({
    pollSeconds: 25,
    elapsedMs: 25140,
    hosts: {
      'com.apple.springboard': {
        state: 'runningBackground',
        alertCount: 0,
        textPresent: false,
        continueExists: false,
        continueHittable: false,
      },
      'com.apple.SafariViewService': {
        state: 'runningForeground',
        alertCount: 1,
        textPresent: true,
        continueExists: true,
        continueHittable: true,
      },
    },
  })
  const serialized = JSON.stringify(parsed)
  expect(serialized).not.toContain('should-be-dropped')
  expect(serialized).not.toContain('attempt=123')
  expect(serialized).not.toContain('com.evil.unlisted')

  expect(parseSystemConsentDiagnostic('unrelated line')).toBeNull()
  expect(parseSystemConsentDiagnostic('system-consent-diag {invalid')).toBeNull()
  expect(parseSystemConsentDiagnostic(`system-consent-diag ${JSON.stringify({ pollSeconds: -1, elapsedMs: 100 })}`)).toBeNull()
})

test('system consent failure diagnostics instrument the generated DriverTests.swift template idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tipami-consent-diag-'))
  try {
    const templatePath = resolve(process.cwd(), 'node_modules/craft-native/dist/ios/templates/testing/DriverTests.swift.template')
    const driverPath = join(dir, 'DriverTests.swift')
    writeFileSync(driverPath, readFileSync(templatePath, 'utf8'))

    expect(instrumentScrollFailureDiagnostics(driverPath)).toBe(true)
    expect(instrumentSystemConsentDiagnostics(driverPath)).toBe(true)
    const instrumented = readFileSync(driverPath, 'utf8')
    expect(instrumented).toContain('post("/save?name=failed-system-consent.png", XCUIScreen.main.screenshot().pngRepresentation)')
    expect(instrumented).toContain('post("/save?name=failed-system-tree.txt", Data(springboard.debugDescription.utf8))')
    expect(instrumented).toContain('note("system-consent-diag \\(json)")')
    expect(instrumented).toContain('check(consentFound, "systemexpect \\(text)")')

    // Idempotent second call leaves the file untouched.
    expect(instrumentSystemConsentDiagnostics(driverPath)).toBe(true)
    expect(readFileSync(driverPath, 'utf8')).toBe(instrumented)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('payment geometry distinguishes the web Pay button from Safari and the keyboard without saving field contents', () => {
  const report = reportPaymentAccessibility(`
    Button, 0x1, {{0, 0}, {32, 44}}, label: 'Pay in test mode'
    WebView, 0x2, value: 'https://tipami.org/payment?token=private'
      TextField, 0x3, label: 'Email', value: 'private@example.test'
      Button, 0x4, {{32, 514.2}, {150, 47}}, label: 'Pay in test mode'
      Button, 0x5, {{0, 0}, {150, 47}}, label: 'Done'
    Button, 0x6, {{335, 483}, {44, 44}}, label: 'Done'
    Keyboard, 0x7, {{0, 568}, {393, 284}}
  `)
  expect(report.paymentControls.pay?.maxY).toBe(561.2)
  expect(report.paymentControls.keyboard?.minY).toBe(568)
  expect(report.paymentControls.done?.minY).toBe(483)
  expect(JSON.stringify(report)).not.toContain('private')
  expect(reportPaymentAccessibility('').paymentControls).toEqual({ pay: null, done: null, keyboard: null })
})

test('receipt diagnostics show whether Track order was actionable without retaining the receipt', () => {
  const report = reportPaymentAccessibility(`
    Button, 0x1, {{32, 282}, {329, 52}}, identifier: 'native-checkout-track-order', label: 'private receipt', Disabled
    WebView, 0x2, value: 'private tracking token'
      Button, 0x3, {{32, 112}, {329, 52}}, identifier: 'native-checkout-track-order'
  `)
  expect(report.trackingButtons).toHaveLength(1)
  expect(report.trackingButtons[0]).toMatchObject({ enabled: false, frame: { minY: 282, maxY: 334 } })
  expect(JSON.stringify(report)).not.toContain('private')
})
