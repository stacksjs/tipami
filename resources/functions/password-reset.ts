/**
 * The link in a password reset mail: `/reset-password#token=...&email=...`.
 *
 * The credential is in the fragment, so it is in no request, no server log and
 * no Referer header.
 */
export function readResetLink(): { token: string, email: string } | null {
  const fragment = new URLSearchParams(globalThis.location?.hash.slice(1) ?? '')
  const token = fragment.get('token') ?? ''
  const email = fragment.get('email') ?? ''
  return token && email ? { token, email } : null
}

/** Take a spent link out of the address bar and the history entry. */
export function forgetResetLink(): void {
  const { pathname, search } = globalThis.location
  globalThis.history.replaceState(globalThis.history.state, '', pathname + search)
}
