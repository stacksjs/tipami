import type { NativeCraft } from '@stacksjs/stx/native'

/**
 * Canonical Tipami brand mark path (map pin with a sprout growing inside it).
 * Matches `public/images/logos/tipami.svg` verbatim (`viewBox="0 0 48 48"`).
 */
export const TIPAMI_MARK_PATH = 'M24 41.8C24 41.8 11.2 31.4 11.2 19.4a12.8 12.8 0 0 1 25.6 0C36.8 31.4 24 41.8 24 41.8ZM22.95 28.4V23C19 22.5 16.7 19.9 16.7 15.6C20.5 15.6 23.2 17.3 24 20.6C24.8 17 27.5 14.8 31.3 14.8C31.3 19.4 28.9 22.1 25.05 22.7V28.4a1.05 1.05 0 0 1-2.1 0Z'

export const SPLASH_INTRO_TIMING = {
  enterDurationMs: 260,
  holdUntilMs: 640,
  exitDurationMs: 280,
  totalDurationMs: 920,
  reducedHoldUntilMs: 360,
  reducedExitDurationMs: 180,
  reducedTotalDurationMs: 540,
  frameStepMs: 32,
} as const

export type SplashIntroStage = 'initial' | 'enter' | 'hold' | 'exit-soft' | 'exit-mid' | 'exit-end' | 'done'

export interface SplashIntroClasses {
  stage: SplashIntroStage
  overlay: string
  mark: string
  wordmark: string
}

const playedHosts = new WeakSet<object>()
let fallbackPlayed = false

/**
 * Claim the fresh-open splash intro once per native app process.
 * Returns `true` on cold launch and `false` on tab switches or returning to Home.
 */
export function consumeFreshSplashIntro(host?: NativeCraft | object | null): boolean {
  if (host && typeof host === 'object') {
    if (playedHosts.has(host))
      return false
    playedHosts.add(host)
    return true
  }
  if (fallbackPlayed)
    return false
  fallbackPlayed = true
  return true
}

/** Reset process-scoped splash tracking for isolated unit tests. */
export function resetNativeSplashIntroForTests(host?: NativeCraft | object | null): void {
  fallbackPlayed = false
  if (host && typeof host === 'object')
    playedHosts.delete(host)
}

export function prefersReducedSplashMotion(host?: NativeCraft | null): boolean {
  const extended = host as (NativeCraft & {
    accessibility?: { reduceMotion?: boolean, isReduceMotionEnabled?: boolean }
  }) | null | undefined
  if (extended?.accessibility?.reduceMotion === true || extended?.accessibility?.isReduceMotionEnabled === true)
    return true
  if (typeof globalThis.matchMedia === 'function') {
    try {
      return globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
    }
    catch {
      return false
    }
  }
  return false
}

/**
 * Compute deterministic Crosswind utility classes for each stage of the
 * Polymarket-style fresh-open splash intro across iOS, Android, and macOS.
 */
export function splashStageClasses(elapsedMs: number, reducedMotion = false): SplashIntroClasses {
  const t = Math.max(0, elapsedMs)

  if (reducedMotion) {
    if (t >= SPLASH_INTRO_TIMING.reducedTotalDurationMs) {
      return {
        stage: 'done',
        overlay: 'opacity-0',
        mark: 'opacity-0',
        wordmark: 'opacity-0',
      }
    }
    if (t >= SPLASH_INTRO_TIMING.reducedHoldUntilMs) {
      const progress = (t - SPLASH_INTRO_TIMING.reducedHoldUntilMs) / SPLASH_INTRO_TIMING.reducedExitDurationMs
      const stage: SplashIntroStage = progress < 0.34 ? 'exit-soft' : progress < 0.67 ? 'exit-mid' : 'exit-end'
      const overlay = stage === 'exit-soft' ? 'opacity-70' : stage === 'exit-mid' ? 'opacity-35' : 'opacity-10'
      return {
        stage,
        overlay,
        mark: 'opacity-100',
        wordmark: 'opacity-100',
      }
    }
    return {
      stage: 'hold',
      overlay: 'opacity-100',
      mark: 'opacity-100',
      wordmark: 'opacity-100',
    }
  }

  if (t >= SPLASH_INTRO_TIMING.totalDurationMs) {
    return {
      stage: 'done',
      overlay: 'opacity-0',
      mark: 'opacity-0 -translate-y-2',
      wordmark: 'opacity-0 -translate-y-1',
    }
  }

  if (t < 60) {
    return {
      stage: 'initial',
      overlay: 'opacity-100',
      mark: 'opacity-90 translate-y-1',
      wordmark: 'opacity-0 translate-y-3',
    }
  }

  if (t < SPLASH_INTRO_TIMING.enterDurationMs) {
    return {
      stage: 'enter',
      overlay: 'opacity-100',
      mark: 'opacity-100 translate-y-0',
      wordmark: 'opacity-70 translate-y-1',
    }
  }

  if (t < SPLASH_INTRO_TIMING.holdUntilMs) {
    return {
      stage: 'hold',
      overlay: 'opacity-100',
      mark: 'opacity-100 translate-y-0',
      wordmark: 'opacity-100 translate-y-0',
    }
  }

  const exitProgress = (t - SPLASH_INTRO_TIMING.holdUntilMs) / SPLASH_INTRO_TIMING.exitDurationMs
  if (exitProgress < 0.34) {
    return {
      stage: 'exit-soft',
      overlay: 'opacity-80',
      mark: 'opacity-95 -translate-y-0.5',
      wordmark: 'opacity-80 -translate-y-0.5',
    }
  }
  if (exitProgress < 0.67) {
    return {
      stage: 'exit-mid',
      overlay: 'opacity-40',
      mark: 'opacity-70 -translate-y-1',
      wordmark: 'opacity-45 -translate-y-1',
    }
  }
  return {
    stage: 'exit-end',
    overlay: 'opacity-10',
    mark: 'opacity-30 -translate-y-2',
    wordmark: 'opacity-15 -translate-y-1',
  }
}

export interface SplashTimelineOptions {
  reducedMotion?: boolean
  onStage: (classes: SplashIntroClasses) => void
  onDone: () => void
  now?: () => number
}

/**
 * Drive the splash intro stage timeline and return a stop/cleanup callback.
 */
export function startSplashIntroTimeline(options: SplashTimelineOptions): () => void {
  const reducedMotion = options.reducedMotion === true
  const now = options.now ?? (() => Date.now())
  const startedAt = now()
  let stopped = false
  let lastStage: SplashIntroStage | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const emitIfChanged = (elapsedMs: number): SplashIntroClasses => {
    const next = splashStageClasses(elapsedMs, reducedMotion)
    if (next.stage !== lastStage) {
      lastStage = next.stage
      options.onStage(next)
    }
    return next
  }

  const step = () => {
    if (stopped)
      return
    const next = emitIfChanged(now() - startedAt)
    if (next.stage === 'done') {
      stopped = true
      clear()
      options.onDone()
      return
    }
    timer = setTimeout(step, SPLASH_INTRO_TIMING.frameStepMs)
  }

  emitIfChanged(0)
  timer = setTimeout(step, SPLASH_INTRO_TIMING.frameStepMs)

  return () => {
    stopped = true
    clear()
  }
}
