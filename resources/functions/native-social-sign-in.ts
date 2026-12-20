import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { readSessionHandoffCode } from '@stacksjs/composables/session-handoff'
import type { NativeApi } from './native-api'

/**
 * Social sign-in from the native app.
 *
 * The framework's callback ends with a one-use code in the return URL's
 * fragment (`#stx_handoff=<code>`). A browser redeems it with the HttpOnly
 * cookie set beside it, but the app's sign-in sheet keeps its own cookie jar,
 * so the app binds the code PKCE-style instead: it starts the flow with
 * `handoff_challenge` (the SHA-256 of a verifier only it holds) and redeems
 * with `{ code, verifier }`. A code read out of the sheet's history is useless
 * without the verifier.
 */

export const NATIVE_SOCIAL_RETURN = 'tipami://auth-callback'

export interface NativeSocialHost {
  crypto?: { randomUUID: () => Promise<string> }
  browser?: { open: (url: string, options?: { mode?: 'safari' | 'auth', callbackScheme?: string }) => Promise<{ cancelled?: boolean, url?: string, error?: string }> }
}

export type NativeSessionAnswer =
  | { kind: 'signed-in', token: string, user: unknown }
  | { kind: 'two-factor', challengeToken: string }

export type NativeSocialResult = NativeSessionAnswer | { kind: 'cancelled' }

export interface NativeHandoffPkce {
  verifier: string
  challenge: string
}

/** A 244-bit verifier from two random UUIDs, and its lowercase hex SHA-256. */
export async function createNativeHandoffPkce(host: NativeSocialHost): Promise<NativeHandoffPkce> {
  if (!host.crypto)
    throw Object.assign(new Error('Secure random numbers are unavailable.'), { code: 'SECURE_SESSION_UNAVAILABLE' })
  const verifier = `${await host.crypto.randomUUID()}${await host.crypto.randomUUID()}`.replaceAll('-', '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(verifier))
    throw Object.assign(new Error('Secure random numbers are unavailable.'), { code: 'SECURE_SESSION_UNAVAILABLE' })
  return { verifier, challenge: bytesToHex(sha256(utf8ToBytes(verifier))) }
}

/** The handoff code in a `tipami://auth-callback#stx_handoff=…` return, or null. */
export function nativeHandoffCode(callbackUrl: string): string | null {
  const hash = callbackUrl.indexOf('#')
  return hash === -1 ? null : readSessionHandoffCode(callbackUrl.slice(hash + 1))
}

/**
 * Read a sign-in answer: LoginAction's, SessionHandoffAction's or
 * VerifyTwoFactorLoginAction's. They share one shape: a token pack, or the
 * 2FA challenge an account with a second factor stops at.
 */
export function readNativeSessionAnswer(body: any): NativeSessionAnswer | null {
  const data = body?.data && typeof body.data === 'object' && !Array.isArray(body.data) ? { ...body.data, ...body } : body
  if (data?.requires_two_factor === true && typeof data.challenge_token === 'string' && data.challenge_token)
    return { kind: 'two-factor', challengeToken: data.challenge_token }
  const token = data?.access_token ?? data?.token
  if (typeof token === 'string' && token)
    return { kind: 'signed-in', token, user: data.user ?? null }
  return null
}

function failed(message: string, code = 'SOCIAL_SIGN_IN_FAILED'): Error {
  return Object.assign(new Error(message), { code })
}

/**
 * Run the provider sign-in in the system's auth sheet and redeem its code.
 * Resolves `cancelled` when the person closed the sheet, and throws for
 * anything that went wrong on the way.
 */
export async function nativeSocialSignIn(
  host: NativeSocialHost,
  api: Pick<NativeApi, 'origin' | 'send'>,
  provider: string,
): Promise<NativeSocialResult> {
  if (!host.browser)
    throw failed('The sign-in sheet is unavailable.')
  const { verifier, challenge } = await createNativeHandoffPkce(host)
  const query = new URLSearchParams({ redirect_to: NATIVE_SOCIAL_RETURN, handoff_challenge: challenge })
  const result = await host.browser.open(`${api.origin}/auth/${encodeURIComponent(provider)}?${query}`, { mode: 'auth', callbackScheme: 'tipami' })
  if (result?.cancelled)
    return { kind: 'cancelled' }
  if (result?.error)
    throw failed(result.error)
  const code = nativeHandoffCode(String(result?.url ?? ''))
  if (!code)
    throw failed('The provider did not complete the sign-in.')

  const handoff = await api.send('/auth/handoff', 'POST', { code, verifier })
  const answer = handoff.ok ? readNativeSessionAnswer(handoff.body) : null
  if (!answer)
    throw failed('The sign-in could not be redeemed.')
  return answer
}

/** Finish a sign-in that stopped at the 2FA challenge with an authenticator or recovery code. */
export async function verifyNativeTwoFactor(
  api: Pick<NativeApi, 'send'>,
  challengeToken: string,
  code: string,
): Promise<{ kind: 'signed-in', token: string, user: unknown } | { kind: 'rejected' } | { kind: 'expired' }> {
  const res = await api.send('/verify-two-factor-login', 'POST', { challenge_token: challengeToken, code: code.replace(/\s+/g, '') })
  const answer = res.ok ? readNativeSessionAnswer(res.body) : null
  if (answer?.kind === 'signed-in')
    return answer
  // A malformed code fails validation and leaves the challenge open. Any code
  // that reached the check spent it (single use, right or wrong), so the
  // sign-in starts over.
  return res.status === 422 ? { kind: 'rejected' } : { kind: 'expired' }
}
