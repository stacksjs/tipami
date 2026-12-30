import { say } from './i18n'
import { showToast } from './toast'

/**
 * What to tell somebody whose action did not go through: the server's own
 * reason when it gave one, else a sentence that says to try again. `null` is a
 * request that never got an answer.
 */
export async function failureReason(response: Response | null | undefined, fallback = say('common.action_failed', 'That did not go through. Please try again.')): Promise<string> {
  const body = await response?.json().catch(() => null)
  return typeof body?.message === 'string' && body.message.trim() ? body.message : fallback
}

/** The same, as a toast, for a control with no error line of its own beside it. */
export async function toastFailure(response?: Response | null, fallback?: string): Promise<void> {
  showToast(await failureReason(response, fallback), 'warning')
}
