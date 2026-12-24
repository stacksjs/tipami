import { apiGet, authToken, loadAuthToken } from './session'

interface Signal<T> {
  (): T
  set: (value: T) => void
}

export interface ViewerDietary { dietaryTags: string[], allergenExclusions: string[] }

/**
 * How far the check has come. A menu without warnings reads as a safe menu, so
 * not knowing is a state of its own: `slow` and `failed` are both said above
 * the dishes until the answer is `known`, or until it turns out nobody is
 * signed in (`none`).
 */
export type DietaryCheck = 'none' | 'asking' | 'slow' | 'known' | 'failed'

const NOTHING: ViewerDietary = { dietaryTags: [], allergenExclusions: [] }

export const DIETARY_SLOW_MS = 1_500
export const DIETARY_TIMEOUT_MS = 12_000

/**
 * What the reader eats and avoids, for the warnings on a menu.
 *
 * `onReset` runs when the person changes, so a filter that belongs to the last
 * one does not stay on.
 */
export function createViewerDietary(state: <T>(initial: T) => Signal<T>, onReset: () => void = () => {}) {
  const viewer = state<ViewerDietary>(NOTHING)
  const check = state<DietaryCheck>('none')
  const checking = state(false)
  let latest = 0

  async function ask(): Promise<void> {
    const request = ++latest
    const current = () => request === latest
    checking.set(true)
    // A retry keeps the failure on screen while it runs.
    if (check() !== 'failed')
      check.set('asking')
    const late = setTimeout(() => {
      if (current() && check() === 'asking')
        check.set('slow')
    }, DIETARY_SLOW_MS)

    try {
      const token = await loadAuthToken()
      if (!current())
        return
      if (!token) {
        check.set('none')
        return
      }
      const response = await apiGet('/api/profile', 'no-store', AbortSignal.timeout(DIETARY_TIMEOUT_MS))
      const body = response.ok ? await response.json() : null
      if (!current())
        return
      // The sign-in has ended: there is no list to check against.
      if (response.status === 401) {
        check.set('none')
        return
      }
      // An answer without the list is not a list with nothing on it.
      if (!Array.isArray(body?.data?.allergenExclusions)) {
        check.set('failed')
        return
      }
      viewer.set({
        dietaryTags: Array.isArray(body.data.dietaryTags) ? body.data.dietaryTags : [],
        allergenExclusions: body.data.allergenExclusions,
      })
      check.set('known')
    }
    catch {
      if (current())
        check.set('failed')
    }
    finally {
      clearTimeout(late)
      if (current())
        checking.set(false)
    }
  }

  /** Somebody signed in or out: the last person's list is not this one's. */
  function accountChanged(): void {
    latest++
    viewer.set(NOTHING)
    check.set('none')
    checking.set(false)
    onReset()
    if (authToken())
      void ask()
  }

  function retry(): void {
    if (!checking())
      void ask()
  }

  function stop(): void {
    latest++
  }

  return { viewer, check, checking, ask, accountChanged, retry, stop }
}
