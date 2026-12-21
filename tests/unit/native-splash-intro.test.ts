import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileScreenSource } from '@stacksjs/stx/native'
import {
  SPLASH_INTRO_TIMING,
  TIPAMI_MARK_PATH,
  consumeFreshSplashIntro,
  prefersReducedSplashMotion,
  resetNativeSplashIntroForTests,
  splashStageClasses,
  startSplashIntroTimeline,
} from '../../resources/functions/native-splash-intro'

const ROOT = process.cwd()

describe('Native fresh-open splash screen intro', () => {
  test('uses the exact canonical Tipami mark SVG path from public/images/logos/tipami.svg', () => {
    const svg = readFileSync(join(ROOT, 'public/images/logos/tipami.svg'), 'utf8')
    expect(svg).toContain(`d="${TIPAMI_MARK_PATH}"`)
    expect(svg).toContain('fill-rule="evenodd"')
  })

  test('plays only once per native host process (fresh open only) and replays on a new process', () => {
    const firstProcess = { platform: 'ios' }
    const secondProcess = { platform: 'android' }

    expect(consumeFreshSplashIntro(firstProcess)).toBe(true)
    expect(consumeFreshSplashIntro(firstProcess)).toBe(false)
    expect(consumeFreshSplashIntro(firstProcess)).toBe(false)

    // A fresh app launch gets a fresh host object and plays the intro once.
    expect(consumeFreshSplashIntro(secondProcess)).toBe(true)
    expect(consumeFreshSplashIntro(secondProcess)).toBe(false)

    resetNativeSplashIntroForTests(firstProcess)
    expect(consumeFreshSplashIntro(firstProcess)).toBe(true)
    resetNativeSplashIntroForTests(firstProcess)
    resetNativeSplashIntroForTests(secondProcess)
  })

  test('produces deterministic enter, hold, and exit Crosswind classes and removes translation under reduced motion', () => {
    const initial = splashStageClasses(0, false)
    expect(initial.stage).toBe('initial')
    expect(initial.overlay).toBe('opacity-100')
    expect(initial.wordmark).toContain('opacity-0')
    expect(initial.wordmark).toContain('translate-y-3')

    const enter = splashStageClasses(120, false)
    expect(enter.stage).toBe('enter')
    expect(enter.mark).toContain('translate-y-0')

    const hold = splashStageClasses(SPLASH_INTRO_TIMING.enterDurationMs + 50, false)
    expect(hold.stage).toBe('hold')
    expect(hold.overlay).toBe('opacity-100')
    expect(hold.mark).toBe('opacity-100 translate-y-0')
    expect(hold.wordmark).toBe('opacity-100 translate-y-0')

    const midExit = splashStageClasses(SPLASH_INTRO_TIMING.holdUntilMs + SPLASH_INTRO_TIMING.exitDurationMs / 2, false)
    expect(midExit.stage).toBe('exit-mid')
    expect(midExit.overlay).toBe('opacity-40')
    expect(midExit.mark).toContain('-translate-y-1')

    const done = splashStageClasses(SPLASH_INTRO_TIMING.totalDurationMs, false)
    expect(done.stage).toBe('done')
    expect(done.overlay).toBe('opacity-0')

    // Reduced motion removes all translate transforms and fades cleanly.
    for (const ms of [0, 120, 360, 450, 540]) {
      const reduced = splashStageClasses(ms, true)
      expect(reduced.mark).not.toContain('translate-y')
      expect(reduced.wordmark).not.toContain('translate-y')
    }
    expect(splashStageClasses(SPLASH_INTRO_TIMING.reducedTotalDurationMs, true).stage).toBe('done')
  })

  test('detects reduced motion from the native host accessibility capability', () => {
    expect(prefersReducedSplashMotion({ accessibility: { reduceMotion: true } } as never)).toBe(true)
    expect(prefersReducedSplashMotion({ accessibility: { isReduceMotionEnabled: true } } as never)).toBe(true)
    expect(prefersReducedSplashMotion({ accessibility: { reduceMotion: false } } as never)).toBe(false)
  })

  test('startSplashIntroTimeline drives stage transitions to completion and supports early dismissal cleanup', async () => {
    let clock = 0
    const stages: string[] = []
    let finished = false
    const stop = startSplashIntroTimeline({
      reducedMotion: false,
      now: () => clock,
      onStage: (next) => {
        stages.push(next.stage)
        clock += 240
      },
      onDone: () => {
        finished = true
      },
    })

    await new Promise(resolve => setTimeout(resolve, 240))
    stop()
    expect(finished).toBe(true)
    expect(stages[0]).toBe('initial')
    expect(stages).toContain('hold')
    expect(stages.at(-1)).toBe('done')

    // Early dismiss cancels before onDone fires.
    let dismissedDone = false
    const cancelEarly = startSplashIntroTimeline({
      reducedMotion: false,
      now: () => 0,
      onStage: () => {},
      onDone: () => {
        dismissedDone = true
      },
    })
    cancelEarly()
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(dismissedDone).toBe(false)
  })

  test('Home.stx compiles cleanly into Craft native IR with NativeSplashIntro mounted', async () => {
    const homePath = join(ROOT, 'resources/native/Home.stx')
    const homeSource = readFileSync(homePath, 'utf8')
    expect(homeSource).toContain('<NativeSplashIntro')

    const compiled = await compileScreenSource(homeSource, homePath, {
      root: ROOT,
      componentsDir: join(ROOT, 'resources/components'),
    })
    const unexpected = compiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
    expect(unexpected).toEqual([])
    const serialized = JSON.stringify(compiled.document)
    expect(serialized).toContain('native-splash-intro')
    expect(serialized).toContain('native-splash-intro-mark')
    expect(serialized).toContain('native-splash-intro-wordmark')
    expect(serialized).toContain('native-home-scroll')
  })
})
