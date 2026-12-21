import { waitFor } from '@stacksjs/testing/browser'

/**
 * Waiting in an acceptance flow, without guessing how long something takes.
 *
 * `waitFor` (from `@stacksjs/testing/browser`) is for something that will
 * happen: it polls the real condition and returns the moment it holds. These
 * are the two cases it does not cover.
 */

export { waitFor }

/**
 * Assert that `holds` stays true for `ms`: nothing polled, nothing was sent,
 * nothing changed. An absence can only be shown by watching for a while, so
 * this does take `ms`; but it watches the whole time and fails the moment the
 * condition breaks, rather than sleeping and looking once at the end, which
 * misses a change that came and went and reports a failure late.
 */
export async function holdsFor(holds: () => Promise<boolean> | boolean, ms: number, message: string, intervalMs = 100): Promise<void> {
  const until = performance.now() + ms
  do {
    if (!await holds())
      throw new Error(`${message} (broke after ${Math.round(ms - (until - performance.now()))} of ${ms} ms)`)
    await Bun.sleep(Math.min(intervalMs, Math.max(0, until - performance.now())))
  } while (performance.now() < until)
  if (!await holds())
    throw new Error(`${message} (broke at the end of ${ms} ms)`)
}

/**
 * Let time pass on purpose, when the time itself is what is under test: a
 * retry pressed partway through an old interval, a second copy made before the
 * first confirmation's deadline. `why` says which deadline it is measured
 * against, so the number is never a guess at how slow something is.
 */
export async function elapse(ms: number, why: string): Promise<void> {
  if (!why.trim())
    throw new Error('Say which deadline this wait is measured against')
  await Bun.sleep(ms)
}
