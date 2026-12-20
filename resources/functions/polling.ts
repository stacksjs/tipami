/**
 * One way to keep a screen current by asking the server again.
 *
 * Every live screen that polls (the kitchen board, the group bill, the courier
 * console) needs the same three things, and each had grown its own partial
 * version of them:
 *
 *   - It waits while the tab is hidden. A board left open in a background tab
 *     all evening must not keep hitting the API, and when the tab comes back
 *     it refreshes at once rather than showing a stale board for a whole
 *     interval.
 *   - It backs off when the server fails: twice the wait after each failure,
 *     up to a ceiling, with jitter so a fleet of tablets that lost the server
 *     together does not come back in lock-step. A success resets it.
 *   - It never overlaps itself, and it stops for good when the screen goes.
 *
 * `run` resolves `false` (or throws) for a failure; anything else is success.
 */

export interface PollerOptions {
  run: () => Promise<boolean | void>
  /** The wait between successful reads. */
  intervalMs: number
  /** The longest wait after repeated failures. Defaults to eight intervals, at most five minutes. */
  maxIntervalMs?: number
  /** Whether the screen is being looked at. Defaults to the document's visibility. */
  isVisible?: () => boolean
  /** Calls `listener` when visibility changes and returns its unsubscribe. Defaults to `visibilitychange`. */
  onVisibilityChange?: (listener: () => void) => () => void
  /** Injectable for tests. */
  random?: () => number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface Poller {
  /** Poll: the next read happens one interval after the last. Safe to call while polling. */
  start: () => void
  /** Stop scheduling reads until `start` is called again, e.g. while a screen shows a refusal. */
  pause: () => void
  /** Read now, and count the next interval from this read. */
  poke: () => Promise<void>
  /** Stop for good; the screen is gone. */
  stop: () => void
  /** Failed reads in a row so far; a success resets it. */
  readonly failures: number
}

function documentVisible(): boolean {
  return globalThis.document?.visibilityState !== 'hidden'
}

function documentVisibilityChanges(listener: () => void): () => void {
  const doc = globalThis.document
  doc?.addEventListener?.('visibilitychange', listener)
  return () => doc?.removeEventListener?.('visibilitychange', listener)
}

/** The wait before the next read after `failures` failures in a row, jittered to 75-125%. */
export function pollDelay(intervalMs: number, failures: number, maxIntervalMs: number, random: () => number = Math.random): number {
  const base = Math.min(maxIntervalMs, intervalMs * 2 ** Math.max(0, failures))
  return Math.round(base * (0.75 + random() * 0.5))
}

export function createPoller(options: PollerOptions): Poller {
  const intervalMs = Math.max(250, options.intervalMs)
  const maxIntervalMs = Math.max(intervalMs, options.maxIntervalMs ?? Math.min(intervalMs * 8, 300_000))
  const isVisible = options.isVisible ?? documentVisible
  const random = options.random ?? Math.random
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let timer: unknown = null
  let running = false
  let pending = false
  let started = false
  let stopped = false
  let failures = 0
  // A read that came due while the tab was hidden happens when it is shown.
  let missedWhileHidden = false

  function clear(): void {
    if (timer !== null)
      clearTimer(timer)
    timer = null
  }

  function schedule(): void {
    clear()
    if (stopped || !started)
      return
    timer = setTimer(tick, pollDelay(intervalMs, failures, maxIntervalMs, random))
  }

  function tick(): void {
    timer = null
    if (stopped)
      return
    if (!isVisible()) {
      missedWhileHidden = true
      return
    }
    void read()
  }

  async function read(): Promise<void> {
    if (stopped)
      return
    if (running) {
      pending = true
      return
    }
    clear()
    running = true
    missedWhileHidden = false
    try {
      const ok = await options.run()
      failures = ok === false ? failures + 1 : 0
    }
    catch {
      failures += 1
    }
    finally {
      running = false
    }
    if (pending && !stopped) {
      pending = false
      return read()
    }
    schedule()
  }

  const unsubscribe = (options.onVisibilityChange ?? documentVisibilityChanges)(() => {
    if (!stopped && started && missedWhileHidden && isVisible())
      void read()
  })

  return {
    start() {
      if (stopped)
        return
      started = true
      if (!running && timer === null)
        schedule()
    },
    pause() {
      started = false
      missedWhileHidden = false
      clear()
    },
    poke() {
      return read()
    },
    stop() {
      stopped = true
      clear()
      unsubscribe()
    },
    get failures() {
      return failures
    },
  }
}
