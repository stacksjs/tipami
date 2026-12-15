import type { AdbCommandResult, RedactedAdbCommand, ScreenshotFailureDiagnostic } from './android-screenshot'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { waitFor } from '@stacksjs/testing/browser'
import { createAndroidEmulator } from 'craft-native/android'
import { byteLength, captureVerifiedAndroidScreenshot, redactAdbArgs, redactAndroidDiagnosticText } from './android-screenshot'

export const packageName = 'org.tipami.app'
type AndroidNode = Record<string, string>

function normalized(text: string) {
  return text.replace(/\s+/g, ' ').trim()
}

function matching(label: string | RegExp) {
  if (label instanceof RegExp)
    return (node: AndroidNode) => [node.text, node['content-desc'], node['resource-id']].some(text => text && label.test(normalized(text)))
  const expected = normalized(label)
  return (node: AndroidNode) => normalized(node.text ?? '') === expected
    || normalized(node['content-desc'] ?? '') === expected
    || node['resource-id'] === label
}

function visibleBounds(node: AndroidNode): [number, number, number, number] | undefined {
  const points = node.bounds?.match(/-?\d+/g)?.map(Number)
  if (points?.length !== 4)
    return

  const [left, top, right, bottom] = points as [number, number, number, number]
  if (left < right && top < bottom)
    return [left, top, right, bottom]
}

export async function startAndroidDevice(sdk: string, artifactsDirectory: string, image = process.arch === 'arm64'
  ? 'system-images;android-35;default;arm64-v8a'
  : 'system-images;android-35;google_apis;x86_64') {
  const emulator = await createAndroidEmulator({
    sdkRoot: sdk,
    sdkmanager: resolve(sdk, 'cmdline-tools/latest/bin/sdkmanager'),
    avdmanager: resolve(sdk, 'cmdline-tools/latest/bin/avdmanager'),
    image,
    acceleration: 'hardware',
    virtualCpus: 3,
    memoryMb: 3072,
    artifactsDirectory,
  })
  const scrollGestures: {
    at: number
    target: string
    viewport?: string
    from: { x: string, y: string }
    to: { x: string, y: string }
    screenIds: string[]
    startTargets: string[]
    endTargets: string[]
    screensAfter?: string[]
  }[] = []
  const horizontalScrollAttempts: {
    at: number
    target: string
    row: string
    bounds?: string
    visibleControls: string[]
    outcome: 'missing row' | 'found' | 'swipe start' | 'swipe end' | 'waiting'
  }[] = []

  const MAX_ADB_HISTORY = 40
  const recentAdbCommands: RedactedAdbCommand[] = []
  const screenshotFailures: ScreenshotFailureDiagnostic[] = []

  async function runAdb(args: string[], timeoutMs = 60_000): Promise<AdbCommandResult> {
    const started = performance.now()
    const child = Bun.spawn([emulator.adb, '-s', emulator.serial, ...args], {
      env: emulator.env,
      stdout: 'pipe',
      stderr: 'pipe',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text().catch(() => ''),
      new Response(child.stderr).text().catch(() => ''),
    ])
    const durationMs = Math.round(performance.now() - started)
    const signal = child.signalCode ? String(child.signalCode) : null
    const timedOut = signal === 'SIGTERM' && durationMs >= timeoutMs - 50
    const entry: RedactedAdbCommand = {
      at: Date.now(),
      args: redactAdbArgs(args, artifactsDirectory),
      exitCode,
      durationMs,
      stdoutBytes: byteLength(stdout),
      stderrBytes: byteLength(stderr),
      ...(exitCode !== 0 ? { errorSnippet: redactAndroidDiagnosticText(stderr || stdout, artifactsDirectory) } : {}),
    }
    if (recentAdbCommands.length >= MAX_ADB_HISTORY)
      recentAdbCommands.shift()
    recentAdbCommands.push(entry)
    return { exitCode, signal, durationMs, stdout, stderr, timedOut }
  }

  async function adb(...args: string[]): Promise<string> {
    const result = await runAdb(args)
    const failure = args.includes('text')
      ? 'shell input text failed'
      : `${redactAdbArgs(args, artifactsDirectory).join(' ')}: ${redactAndroidDiagnosticText(result.stderr || result.stdout, artifactsDirectory)}`
    assert.equal(result.exitCode, 0, `adb ${failure}`)
    return result.stdout.trim()
  }

  async function uiNodes(): Promise<AndroidNode[]> {
    const deviceUi = '/data/local/tmp/tipami-acceptance.xml'
    try {
      await adb('shell', 'uiautomator', 'dump', deviceUi)
      const xml = await adb('exec-out', 'cat', deviceUi)
      return Array.from(xml.matchAll(/<node\s+([^>]+)>/g), ([, attributes]) =>
        Object.fromEntries(Array.from(attributes!.matchAll(/([\w:-]+)="([^"]*)"/g), match => [match[1]!, match[2]!])),
      )
    }
    catch {
      return []
    }
  }

  async function tapNode(node: AndroidNode) {
    const bounds = visibleBounds(node)
    assert(bounds, 'Expected a native control with visible screen bounds')
    const [left, top, right, bottom] = bounds
    const x = Math.round((left + right) / 2)
    const y = Math.round((top + bottom) / 2)
    await adb('shell', 'input', 'tap', String(x), String(y))
    return { x, y }
  }

  async function findNode(
    label: string | RegExp,
    scroll?: 'up' | 'down',
    enabled = false,
    swipeFraction = 0.5,
    ready?: (node: AndroidNode) => boolean | Promise<boolean>,
    scrollWithin?: string,
  ) {
    let remaining = scroll ? 8 : 0
    let previousGesture: typeof scrollGestures[number] | undefined
    const matches = matching(label)
    return waitFor(async () => {
      const nodes = await uiNodes()
      const screenIds = nodes.map(node => node['resource-id']).filter(id => /^native-.*-scroll$/.test(id ?? ''))
      if (previousGesture && screenIds.length) {
        previousGesture.screensAfter = screenIds
        previousGesture = undefined
      }
      const candidates = nodes.filter(node => matches(node) && (!enabled || node.enabled === 'true') && visibleBounds(node))
      for (const candidate of candidates) {
        if (!ready || await ready(candidate))
          return candidate
      }
      // Craft identifies the scroll viewport on the refresh wrapper. Android
      // reports scrollability on the native scrolling child inside it.
      const scrollBounds = scrollWithin
        ? nodes.filter(node => node['resource-id'] === scrollWithin).map(visibleBounds).find(Boolean)
        : nodes
            .filter(node => node.scrollable === 'true' && !/HorizontalScrollView/i.test(node.class ?? ''))
            .map(visibleBounds)
            .filter((frame): frame is [number, number, number, number] => Boolean(frame))
            .sort((a, b) => (b[3] - b[1]) - (a[3] - a[1]))[0]
      if (scrollBounds && remaining > 0) {
        remaining--
        const [left, top, right, bottom] = scrollBounds
        const x = String(Math.round(left + (right - left) * swipeFraction))
        const start = String(Math.round(top + (bottom - top) * 0.75))
        const end = String(Math.round(top + (bottom - top) * 0.3))
        const from = { x, y: scroll === 'down' ? start : end }
        const to = { x, y: scroll === 'down' ? end : start }
        const targetsAt = (point: { x: string, y: string }) => {
          const x = Number(point.x)
          const y = Number(point.y)
          return nodes.flatMap((node) => {
            const id = node['resource-id']
            const frame = visibleBounds(node)
            if (!id?.startsWith('native-') || !frame)
              return []
            const [left, top, right, bottom] = frame
            return x >= left && x < right && y >= top && y < bottom ? [id] : []
          })
        }
        previousGesture = { at: Date.now(), target: String(label), viewport: scrollWithin, from, to, screenIds, startTargets: targetsAt(from), endTargets: targetsAt(to) }
        scrollGestures.push(previousGesture)
        await adb('shell', 'input', 'swipe', from.x, from.y, to.x, to.y, '350')
      }
      return undefined
    }, 35_000, { label: String(label) })
  }

  async function press(label: string, scroll?: 'up' | 'down', scrollWithin?: string) {
    await tapNode(await findNode(label, scroll, true, undefined, undefined, scrollWithin))
  }

  async function visibleInHorizontalRow(label: string, rowId: string, toward: 'start' | 'end') {
    const matches = matching(label)
    let direction: 'start' | 'end' = toward
    let remaining = 5
    let reversed = false
    let lastSignature = ''
    return waitFor(async () => {
      const nodes = await uiNodes()
      const row = nodes.find(node => node['resource-id'] === rowId)
      const bounds = row && visibleBounds(row)
      const attempt: typeof horizontalScrollAttempts[number] = {
        at: Date.now(), target: label, row: rowId, bounds: row?.bounds, visibleControls: [], outcome: 'missing row',
      }
      horizontalScrollAttempts.push(attempt)
      if (!bounds)
        return undefined
      const [left, top, right, bottom] = bounds
      const inRow = nodes.filter((node) => {
        const frame = visibleBounds(node)
        return Boolean(frame && frame[0] >= left && frame[2] <= right && frame[1] >= top && frame[3] <= bottom && node.enabled === 'true')
      })
      attempt.visibleControls = inRow.flatMap(node => node['resource-id'] ? [node['resource-id']] : [])
      const button = inRow.find(matches)
      if (button) {
        attempt.outcome = 'found'
        return button
      }
      const signature = inRow.map(node => `${node['resource-id'] ?? ''}|${node.text ?? ''}|${node['content-desc'] ?? ''}|${node.bounds ?? ''}`).join(';')
      if (lastSignature && signature === lastSignature) {
        if (!reversed) {
          direction = direction === 'end' ? 'start' : 'end'
          reversed = true
          remaining = 8
          lastSignature = ''
        }
        else {
          remaining = 0
        }
      }
      else if (remaining === 0 && !reversed) {
        direction = direction === 'end' ? 'start' : 'end'
        reversed = true
        remaining = 8
        lastSignature = ''
      }
      attempt.outcome = 'waiting'
      if (remaining > 0) {
        attempt.outcome = direction === 'end' ? 'swipe end' : 'swipe start'
        remaining--
        lastSignature = signature
        const leading = Math.round(left + (right - left) * 0.2)
        const trailing = Math.round(right - (right - left) * 0.2)
        const [from, to] = direction === 'end' ? [trailing, leading] : [leading, trailing]
        const y = String(Math.round((top + bottom) / 2))
        await adb('shell', 'input', 'swipe', String(from), y, String(to), y, '350')
      }
    }, 35_000, { label: `${label} in ${rowId}` })
  }

  async function pressInHorizontalRow(label: string, rowId: string, toward: 'start' | 'end') {
    await tapNode(await visibleInHorizontalRow(label, rowId, toward))
  }

  function imeIsVisible(displays: string) {
    return /\btype=ime\b[^\r\n]*\bvisible=true\b/.test(displays)
  }

  async function dismissKeyboard(viewportIsObscured?: () => Promise<boolean>) {
    const keyboardIsVisible = async () => imeIsVisible(await adb('shell', 'dumpsys', 'window', 'displays'))
      || Boolean(await viewportIsObscured?.())
    if (!await keyboardIsVisible())
      return false

    await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
    await waitFor(async () => !await keyboardIsVisible(), 12_000, { label: 'Android dismissed the keyboard' })
    return true
  }

  function describeFocus(node?: AndroidNode) {
    return node ? {
      packageName: node.package,
      id: node['resource-id'],
      className: node.class,
      bounds: node.bounds,
      enabled: node.enabled === 'true',
      focused: node.focused === 'true',
    } : null
  }

  async function enterText(id: string, value: string, checkValue = true, trace?: { hint: string }) {
    const isField = (node: AndroidNode) => node.class === 'android.widget.EditText' && node.package === packageName
      && node['resource-id'] === id
    const matchesField = (node: AndroidNode) => isField(node) && node.enabled === 'true'
    const field = await waitFor(async () => (await uiNodes()).find(matchesField), 25_000, { label: id })
    const expectedCharacters = [...value]
    const firstCharacter = expectedCharacters[0]
    const prefixes: {
      phase: 'beforeTap' | 'focused' | 'afterFirstKey'
      textLength: number | null
      hint: boolean
      matchesFirst: boolean
      doublesFirst: boolean
      leadingWhitespace: boolean
      focused: boolean
    }[] = []
    function recordPrefix(phase: typeof prefixes[number]['phase'], node?: AndroidNode) {
      if (!trace)
        return

      const text = node?.text
      const length = text === undefined ? null : [...text].length
      prefixes.push({
        phase,
        textLength: length,
        hint: text === trace.hint,
        matchesFirst: length === 1 && text === firstCharacter,
        doublesFirst: length === 2 && text === firstCharacter?.repeat(2),
        leadingWhitespace: Boolean(text && /^\s/u.test(text)),
        focused: node?.focused === 'true',
      })
    }

    recordPrefix('beforeTap', field)
    const tappedAt = performance.now()
    // An autofocus field already accepts keys. Its original bounds can now
    // overlap the keyboard, where a second tap would type an extra character.
    const tap = field.focused === 'true' ? null : await tapNode(field)
    const observations: {
      elapsedMs: number
      field: ReturnType<typeof describeFocus>
      focusedControl: ReturnType<typeof describeFocus>
    }[] = []
    try {
      const focused = await waitFor(async () => {
        const nodes = await uiNodes()
        observations.push({
          elapsedMs: Math.round(performance.now() - tappedAt),
          field: describeFocus(nodes.find(isField)),
          focusedControl: describeFocus(nodes.find(node => node.focused === 'true')),
        })
        return nodes.find(node => matchesField(node) && node.focused === 'true')
      }, 15_000, { label: `${id} has keyboard focus` })
      recordPrefix('focused', focused)
    }
    catch (error) {
      const displays = await adb('shell', 'dumpsys', 'window', 'displays').catch(() => null)
      const window = displays?.match(/\bmCurrentFocus=Window\{[^\r\n]*?\bu\d+ ([\w.$/]+)/)?.[1] ?? null
      const diagnostics = { field: describeFocus(field), tap, observations, window, imeVisible: displays === null ? null : imeIsVisible(displays) }
      await Bun.write(resolve(artifactsDirectory, 'android-input-focus.json'), JSON.stringify(diagnostics, null, 2))
        .catch(() => console.warn('Could not save Android input focus evidence.'))
      throw error
    }

    // Issue a fresh key event for each character, as the Android keyboard does.
    for (const [index, character] of expectedCharacters.entries()) {
      const key = character === ' ' ? '%s' : character
      await adb('shell', 'input', 'text', `'${key.replaceAll("'", "'\\''")}'`)
      if (trace && index === 0)
        recordPrefix('afterFirstKey', (await uiNodes()).find(isField))
    }
    if (trace)
      await Bun.write(resolve(artifactsDirectory, 'android-input-prefix.json'), JSON.stringify({ id, tap, prefixes }, null, 2))
        .catch(() => console.warn('Could not save Android input prefix evidence.'))

    if (checkValue) {
      const valueObservations: {
        elapsedMs: number
        field: ReturnType<typeof describeFocus>
        focusedControl: ReturnType<typeof describeFocus>
        textLength: number | null
        firstMismatch: number | null
        singleInsertion: number | null
      }[] = []
      const typedAt = performance.now()
      try {
        await waitFor(async () => {
          const nodes = await uiNodes()
          const observed = nodes.find(isField)
          const actual = observed?.text
          const characters = actual === undefined ? null : [...actual]
          const mismatch = characters && expectedCharacters.findIndex((character, index) => character !== characters[index])
          const firstMismatch = mismatch === -1 ? (actual === value ? null : expectedCharacters.length) : mismatch
          // Compare without retaining text from fields that may hold account data.
          const singleInsertion = characters?.length === expectedCharacters.length + 1 && firstMismatch !== null
            && characters.toSpliced(firstMismatch, 1).join('') === value
            ? firstMismatch
            : null
          valueObservations.push({
            elapsedMs: Math.round(performance.now() - typedAt),
            field: describeFocus(observed),
            focusedControl: describeFocus(nodes.find(node => node.focused === 'true')),
            textLength: characters?.length ?? null,
            firstMismatch,
            singleInsertion,
          })
          return observed && matchesField(observed) && actual === value
        }, 15_000, { label: `${id} contains the fixture text` })
      }
      catch (error) {
        const displays = await adb('shell', 'dumpsys', 'window', 'displays').catch(() => null)
        const diagnostics = { field: describeFocus(field), tap, observations, expectedLength: expectedCharacters.length, valueObservations, imeVisible: displays === null ? null : imeIsVisible(displays) }
        await Bun.write(resolve(artifactsDirectory, 'android-input-value.json'), JSON.stringify(diagnostics, null, 2))
          .catch(() => console.warn('Could not save Android input value evidence.'))
        throw error
      }
    }
    await dismissKeyboard()
  }

  async function open(path: string) {
    await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', `tipami://${path}`, '-p', packageName)
  }

  async function screenshot(name: string) {
    return captureVerifiedAndroidScreenshot({
      name,
      artifactsDirectory,
      runAdb,
      recentCommands: recentAdbCommands,
      failures: screenshotFailures,
    })
  }

  return { adb, uiNodes, tapNode, visible: findNode, press, visibleInHorizontalRow, pressInHorizontalRow, enterText, dismissKeyboard, open, screenshot, scrollGestures, horizontalScrollAttempts, recentAdbCommands, dispose: emulator.dispose }
}
