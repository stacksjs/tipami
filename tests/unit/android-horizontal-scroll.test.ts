import type { AndroidNode } from '../acceptance/android-horizontal-scroll'
import { describe, expect, test } from 'bun:test'
import {
  androidTapTarget,
  createHorizontalScrollController,
  isValidUiAutomatorDump,
  parseAndroidUiNodes,
  shouldRecordAdbErrorSnippet,
  verticalScrollBounds,
  visibleHeight,
} from '../acceptance/android-horizontal-scroll'

test('searching for a browser return link never swipes the reopened native receipt', () => {
  const native = { 'resource-id': 'native-place-scroll', package: 'org.tipami.app', scrollable: 'true', bounds: '[0,275][1080,2337]' }
  const browser = { package: 'com.android.chrome', scrollable: 'true', bounds: '[0,200][1080,1800]' }
  const scope = { package: browser.package }
  expect(verticalScrollBounds([native], scope)).toBeUndefined()
  expect(verticalScrollBounds([native, browser], scope)).toEqual([0, 200, 1080, 1800])
  expect(verticalScrollBounds([native, browser])).toEqual([0, 275, 1080, 2337])
  expect(verticalScrollBounds([{ ...native, scrollable: 'false' }], 'native-place-scroll')).toEqual([0, 275, 1080, 2337])
})

test('a dish option scrolls inside the lower sheet while the taller tracking screen remains visible', () => {
  const tracking = { class: 'android.widget.ScrollView', scrollable: 'true', bounds: '[0,275][1080,1212]' }
  const sheet = { 'resource-id': 'native-dish-sheet', scrollable: 'false', bounds: '[0,1212][1080,1875]' }
  const body = { class: 'android.widget.ScrollView', scrollable: 'true', bounds: sheet.bounds }
  expect(verticalScrollBounds([tracking, sheet, body], 'native-dish-sheet')).toEqual([0, 1212, 1080, 1875])
  expect(verticalScrollBounds([tracking], 'native-dish-sheet')).toBeUndefined()
})

test('a clipped Discover input is shorter than the field before scrolling', () => {
  const full = visibleHeight({ bounds: '[42,392][903,518]' })
  expect(full).toBe(126)
  expect(visibleHeight({ bounds: '[42,392][903,393]' })).toBe(1)
  expect(visibleHeight({ bounds: '[42,392][903,392]' })).toBe(0)
  expect(visibleHeight({})).toBe(0)
  expect(visibleHeight({ bounds: '[42,588][903,714]' })).toBe(full)
})

const ROW_ID = 'native-discover-fulfilment-filters'
const DEVICE_UI = '/data/local/tmp/tipami-acceptance.xml'

function makeRowNodes(chips: Array<{ id: string, text: string, left: number, right: number }>): AndroidNode[] {
  return [
    {
      'resource-id': ROW_ID,
      'bounds': '[0,896][1080,1012]',
      'enabled': 'true',
      'class': 'android.widget.HorizontalScrollView',
    },
    ...chips.map(chip => ({
      'resource-id': chip.id,
      'text': chip.text,
      'bounds': `[${chip.left},904][${chip.right},1004]`,
      'enabled': 'true',
      'class': 'android.view.View',
    })),
  ]
}

const matchesText = (expected: string) => (node: AndroidNode) => node.text === expected

const leadingEdgeNodes = makeRowNodes([
  { id: 'native-discover-offers', text: 'Angebote', left: 40, right: 240 },
  { id: 'native-discover-under-30', text: 'Unter 30 Min.', left: 260, right: 540 },
  { id: 'native-discover-top-rated', text: '4.5+ ★', left: 560, right: 760 },
  { id: 'native-discover-budget', text: '€ - €€', left: 780, right: 960 },
])

const midRowNodes = makeRowNodes([
  { id: 'native-discover-top-rated', text: '4.5+ ★', left: 40, right: 220 },
  { id: 'native-discover-budget', text: '€ - €€', left: 240, right: 420 },
  { id: 'native-discover-vegan', text: 'Vegan', left: 440, right: 620 },
  { id: 'native-discover-order-online', text: 'Online bestellen', left: 640, right: 980 },
  // Partially clipped off the right edge of the 1080px row.
  { id: 'native-discover-pickup', text: 'Abholung', left: 1000, right: 1180 },
])

const pickupVisibleNodes = makeRowNodes([
  { id: 'native-discover-budget', text: '€ - €€', left: 40, right: 220 },
  { id: 'native-discover-vegan', text: 'Vegan', left: 240, right: 420 },
  { id: 'native-discover-order-online', text: 'Online bestellen', left: 440, right: 780 },
  { id: 'native-discover-pickup', text: 'Abholung', left: 800, right: 1020 },
])

describe('Android uiautomator dump validation', () => {
  test('accepts standard Android uiautomator dump confirmation', () => {
    const check = isValidUiAutomatorDump(
      {
        exitCode: 0,
        stdout: `UI hierchary dumped to: ${DEVICE_UI}\n`,
        stderr: '',
      },
      DEVICE_UI,
    )
    expect(check).toEqual({ ok: true })
  })

  test('rejects exit-0 uiautomator failure with UiTestAutomationBridge stderr so stale XML is never reused', () => {
    const check = isValidUiAutomatorDump(
      {
        exitCode: 0,
        stdout: '',
        stderr: 'ERROR: null root node returned by UiTestAutomationBridge.\n',
      },
      DEVICE_UI,
    )
    expect(check.ok).toBe(false)
    if (!check.ok)
      expect(check.reason).toContain('UiTestAutomationBridge')
  })

  test('rejects exit-0 idle-state error and redacts host paths', () => {
    const check = isValidUiAutomatorDump(
      {
        exitCode: 0,
        stdout: '',
        stderr: 'ERROR: could not get idle state for /Users/tester/secret',
      },
      DEVICE_UI,
    )
    expect(check.ok).toBe(false)
    if (!check.ok) {
      expect(check.reason).toContain('could not get idle state')
      expect(check.reason).not.toContain('/Users/tester')
    }
  })

  test('rejects missing confirmation, non-zero exit codes, and timeouts', () => {
    expect(isValidUiAutomatorDump({ exitCode: 0, stdout: '', stderr: '' }, DEVICE_UI).ok).toBe(false)
    expect(isValidUiAutomatorDump({ exitCode: 1, stdout: '', stderr: 'failed' }, DEVICE_UI).ok).toBe(false)
    expect(isValidUiAutomatorDump({ exitCode: null, stdout: '', stderr: '', timedOut: true }, DEVICE_UI)).toEqual({
      ok: false,
      reason: 'uiautomator dump timed out',
    })
  })

  test('records redacted adb error snippets for ERROR stderr on exit 0 but ignores adb pull stats and input text', () => {
    expect(shouldRecordAdbErrorSnippet(
      ['shell', 'uiautomator', 'dump', DEVICE_UI],
      { exitCode: 0, stderr: 'ERROR: null root node returned by UiTestAutomationBridge.\n' },
    )).toBe(true)
    expect(shouldRecordAdbErrorSnippet(
      ['pull', '/data/local/tmp/a.png', '/tmp/a.png'],
      { exitCode: 0, stderr: '/data/local/tmp/a.png: 1 file pulled, 0 skipped.\n' },
    )).toBe(false)
    expect(shouldRecordAdbErrorSnippet(
      ['shell', 'input', 'text', 'secret'],
      { exitCode: 1, stderr: 'ERROR: input failed' },
    )).toBe(false)
  })

  test('parses node attributes from uiautomator XML', () => {
    const nodes = parseAndroidUiNodes('<hierarchy><node resource-id="native-discover-pickup" text="Abholung" bounds="[800,904][1020,1004]" enabled="true" /></hierarchy>')
    expect(nodes).toEqual([{
      'resource-id': 'native-discover-pickup',
      'text': 'Abholung',
      'bounds': '[800,904][1020,1004]',
      'enabled': 'true',
    }])
  })
})

describe('Android horizontal row scroll controller (#220)', () => {
  test('retries the same endward direction after a single stalled swipe instead of reversing away from Pickup', () => {
    const controller = createHorizontalScrollController('Abholung', ROW_ID, 'end')

    // Sample 1: clipped Abholung is ignored; driver swipes endward.
    const step1 = controller.step({ nodes: midRowNodes, matches: matchesText('Abholung'), at: 1000 })
    expect(step1.found).toBeUndefined()
    expect(step1.swipe?.direction).toBe('end')
    expect(step1.attempt.outcome).toBe('swipe end')
    expect(step1.attempt.visibleControls).not.toContain('native-discover-pickup')

    // Sample 2: first swipe stalled and did not move the row -> must retry endward, not reverse!
    const step2 = controller.step({ nodes: midRowNodes, matches: matchesText('Abholung'), at: 2000 })
    expect(step2.found).toBeUndefined()
    expect(step2.swipe?.direction).toBe('end')
    expect(step2.attempt.outcome).toBe('swipe end')
    expect(step2.attempt.signatureChanged).toBe(false)
    expect(step2.attempt.stalledCount).toBe(1)
    expect(step2.attempt.reversals).toBe(0)

    // Sample 3: retry swipe succeeded -> Abholung is fully inside row bounds and found.
    const step3 = controller.step({ nodes: pickupVisibleNodes, matches: matchesText('Abholung'), at: 3000 })
    expect(step3.found?.['resource-id']).toBe('native-discover-pickup')
    expect(step3.attempt.outcome).toBe('found')
  })

  test('does not poison scroll state or trigger a false stall when uiautomator dump fails', () => {
    const controller = createHorizontalScrollController('Abholung', ROW_ID, 'end')

    const step1 = controller.step({ nodes: midRowNodes, matches: matchesText('Abholung'), at: 1000 })
    expect(step1.swipe?.direction).toBe('end')

    const failedDump = controller.step({
      nodes: [],
      matches: matchesText('Abholung'),
      dumpError: 'ERROR: null root node returned by UiTestAutomationBridge.',
      at: 2000,
    })
    expect(failedDump.found).toBeUndefined()
    expect(failedDump.swipe).toBeUndefined()
    expect(failedDump.attempt.outcome).toBe('dump failed')
    expect(failedDump.attempt.dumpError).toContain('UiTestAutomationBridge')
    expect(failedDump.attempt.stalledCount).toBe(0)
    expect(failedDump.attempt.reversals).toBe(0)

    const recovered = controller.step({ nodes: pickupVisibleNodes, matches: matchesText('Abholung'), at: 3000 })
    expect(recovered.found?.['resource-id']).toBe('native-discover-pickup')
    expect(recovered.attempt.outcome).toBe('found')
  })

  test('sweeps back endward after reaching the leading edge instead of stalling in waiting state', () => {
    const controller = createHorizontalScrollController('Abholung', ROW_ID, 'end')

    // Even if two consecutive endward swipes stall and force a reversal to start...
    expect(controller.step({ nodes: midRowNodes, matches: matchesText('Abholung') }).swipe?.direction).toBe('end')
    expect(controller.step({ nodes: midRowNodes, matches: matchesText('Abholung') }).swipe?.direction).toBe('end')
    const reversedToStart = controller.step({ nodes: midRowNodes, matches: matchesText('Abholung') })
    expect(reversedToStart.swipe?.direction).toBe('start')
    expect(reversedToStart.attempt.reversals).toBe(1)

    // ...swiping start moves to the leading edge...
    const atLeadingEdge = controller.step({ nodes: leadingEdgeNodes, matches: matchesText('Abholung') })
    expect(atLeadingEdge.swipe?.direction).toBe('start')
    expect(atLeadingEdge.attempt.signatureChanged).toBe(true)

    // ...confirming the leading edge (2 unchanged swipes) reverses BACK to endward instead of surrendering.
    const confirmLeadingEdge = controller.step({ nodes: leadingEdgeNodes, matches: matchesText('Abholung') })
    expect(confirmLeadingEdge.swipe?.direction).toBe('start')
    expect(confirmLeadingEdge.attempt.stalledCount).toBe(1)

    const sweepBackEnd = controller.step({ nodes: leadingEdgeNodes, matches: matchesText('Abholung') })
    expect(sweepBackEnd.swipe?.direction).toBe('end')
    expect(sweepBackEnd.attempt.outcome).toBe('swipe end')
    expect(sweepBackEnd.attempt.reversals).toBe(2)

    const found = controller.step({ nodes: pickupVisibleNodes, matches: matchesText('Abholung') })
    expect(found.found?.['resource-id']).toBe('native-discover-pickup')
    expect(found.attempt.outcome).toBe('found')
  })

  test('reverses from leading edge to find trailing controls when starting with toward=start', () => {
    const controller = createHorizontalScrollController('Online bestellen', ROW_ID, 'start')

    expect(controller.step({ nodes: leadingEdgeNodes, matches: matchesText('Online bestellen') }).swipe?.direction).toBe('start')
    expect(controller.step({ nodes: leadingEdgeNodes, matches: matchesText('Online bestellen') }).swipe?.direction).toBe('start')
    const reversed = controller.step({ nodes: leadingEdgeNodes, matches: matchesText('Online bestellen') })
    expect(reversed.swipe?.direction).toBe('end')
    expect(reversed.attempt.reversals).toBe(1)

    const found = controller.step({ nodes: midRowNodes, matches: matchesText('Online bestellen') })
    expect(found.found?.['resource-id']).toBe('native-discover-order-online')
  })

  test('stops issuing swipes cleanly after exhausting all passes for an absent control', () => {
    const controller = createHorizontalScrollController('Nonexistent', ROW_ID, 'end')
    const outcomes: string[] = []
    for (let i = 0; i < 10; i++) {
      const result = controller.step({ nodes: leadingEdgeNodes, matches: matchesText('Nonexistent') })
      outcomes.push(result.attempt.outcome)
    }
    expect(outcomes).toEqual([
      'swipe end',
      'swipe end',
      'swipe start',
      'swipe start',
      'swipe end',
      'swipe end',
      'waiting',
      'waiting',
      'waiting',
      'waiting',
    ])
  })
})

test('checkout requires a usable target at the current Android display density', () => {
  const ready = androidTapTarget('Physical density: 420\nOverride density: 480', 44)
  expect(ready({ bounds: '[168,2147][912,2148]' })).toBe(false)
  expect(ready({ bounds: '[168,2017][912,2148]' })).toBe(false)
  expect(ready({ bounds: '[168,2016][912,2148]' })).toBe(true)
  expect(ready({ bounds: '[911,1992][912,2148]' })).toBe(false)
  expect(ready({})).toBe(false)
  expect(androidTapTarget('Physical density: 160', 44)({ bounds: '[0,0][44,44]' })).toBe(true)
  expect(() => androidTapTarget('unavailable', 44)).toThrow()
})
