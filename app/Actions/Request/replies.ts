import type { Viewer } from '../Account/access'
import { getCurrentRequest } from '@stacksjs/router'
import { hasImpersonationCredential } from '../Account/impersonation'
import { t } from '../Locale/translate'

/**
 * Refuse any non-`GET` mutation attempted while viewing through an audited
 * support-view credential.
 */
export function refuseSupportViewWrite(request: unknown): Response | null {
  const req = request as { method?: string } | null | undefined
  if (!hasImpersonationCredential(request))
    return null
  const method = String(req?.method ?? 'POST').toUpperCase()
  if (method === 'GET')
    return null
  return errorReply(403, 'support_view_read_only', t('impersonation.read_only'), { headers: privateNoStore })
}

/**
 * A request that needs someone signed in (401, `sign_in_required`) or someone
 * else (403, `forbidden`), in the language of the request.
 */
export function refuse(viewer: Viewer | null) {
  if (!viewer) {
    const blocked = refuseSupportViewWrite(getCurrentRequest())
    if (blocked)
      return blocked
  }
  return viewer
    ? errorReply(403, 'forbidden', t('common.not_yours'))
    : errorReply(401, 'sign_in_required', t('common.sign_in_first'))
}

/** Headers for a reply about one person or one order: never stored by a shared cache. */
export const privateNoStore = { 'Cache-Control': 'private, no-store' }

/**
 * An endpoint's refusal, in the one shape every client reads: `message` is a
 * sentence for the person, already in their language, and `code` is the
 * stable token a client branches on. `extra` carries what a client needs to
 * recover, such as the row that changed underneath it.
 *
 * The framework's `response.error()` answers `{ success, message }`, with no
 * code to branch on and no way to mark the reply private, so the app has its
 * own.
 */
export function errorReply(status: number, code: string, message: string, options: { extra?: Record<string, unknown>, headers?: Record<string, string> } = {}): Response {
  return Response.json({ ...options.extra, message, code }, { status, headers: options.headers })
}

/**
 * The public demo operator reached for something that is not the demo's (see
 * Account/demo-scope.ts). Never cached: whether a request is refused depends on
 * who sent it.
 */
export function demoRefusal() {
  return errorReply(403, 'demo_scope', t('demo_scope.refused'), { headers: privateNoStore })
}
