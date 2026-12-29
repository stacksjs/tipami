import { IMPERSONATION_HEADER } from '@stacksjs/auth'
import {
  canImpersonateUsers,
  clearImpersonationCookie,
  endSupportView,
  hasImpersonationCredential,
  impersonationCookie,
  listImpersonatableUsers,
  startSupportView,
} from '../Account/impersonation'
import { t } from '../Locale/translate'
import { readJsonBody } from '../Request/body'
import { rawParentUserId } from '../Request/identity'
import { errorReply, privateNoStore } from '../Request/replies'

/**
 * `GET /api/admin/impersonation/users`
 *
 * Lists eligible non-admin accounts (restaurants/merchants, farms, kitchens,
 * couriers, and customers) that a verified platform super-admin can open in
 * strictly read-only audited support view.
 */
export async function getAdminImpersonationUsers(request: any) {
  if (hasImpersonationCredential(request))
    return errorReply(403, 'impersonation_nested', t('impersonation.nested'), { headers: privateNoStore })

  const actorId = await rawParentUserId(request)
  if (!actorId)
    return errorReply(401, 'sign_in_required', t('common.sign_in_first'), { headers: privateNoStore })
  if (!await canImpersonateUsers(actorId))
    return errorReply(403, 'forbidden', t('common.not_yours'), { headers: privateNoStore })

  const query = String(request?.query?.q ?? '').slice(0, 100)
  const users = await listImpersonatableUsers(actorId, query)
  return Response.json({ data: users }, { headers: privateNoStore })
}

/**
 * `POST /api/admin/impersonation/start`
 *
 * Starts a 15-minute, strictly read-only, hash-chained audited support-view
 * session via Stacks' native `@stacksjs/auth` impersonation engine.
 */
export async function postAdminImpersonationStart(request: any) {
  if (hasImpersonationCredential(request))
    return errorReply(403, 'impersonation_nested', t('impersonation.nested'), { headers: privateNoStore })

  const actorId = await rawParentUserId(request)
  if (!actorId)
    return errorReply(401, 'sign_in_required', t('common.sign_in_first'), { headers: privateNoStore })
  if (!await canImpersonateUsers(actorId))
    return errorReply(403, 'forbidden', t('common.not_yours'), { headers: privateNoStore })

  const body = await readJsonBody(request)
  const subjectId = Number(body.subjectId ?? body.subject_id ?? body.userId ?? 0)
  const reason = String(body.reason ?? '').trim()

  if (!Number.isSafeInteger(subjectId) || subjectId <= 0 || subjectId === actorId)
    return errorReply(422, 'invalid_subject', t('impersonation.invalid_subject'), { headers: privateNoStore })
  if (reason.length < 10 || reason.length > 500)
    return errorReply(422, 'invalid_reason', t('impersonation.invalid_reason'), { headers: privateNoStore })

  try {
    const started = await startSupportView(request, subjectId, reason)
    const headers = new Headers(privateNoStore)
    headers.append('Set-Cookie', impersonationCookie(started.credential, started.session.expiresAt))
    return Response.json({
      data: {
        landingPath: started.landingPath,
        subject: {
          id: started.subject.id,
          name: started.subject.name,
          email: started.subject.email,
        },
        session: {
          id: started.session.id,
          expiresAt: started.session.expiresAt,
          reason: started.session.reason,
        },
      },
    }, { status: 201, headers })
  }
  catch (error) {
    const message = error instanceof Error ? error.message : t('impersonation.start_failed')
    return errorReply(403, 'impersonation_refused', message, { headers: privateNoStore })
  }
}

/**
 * `POST /api/admin/impersonation/stop`
 *
 * Ends the active support-view session atomically in the audit chain and
 * clears the `stacks_impersonation` browser cookie.
 */
export async function postAdminImpersonationStop(request: any) {
  if (request?.headers?.has?.(IMPERSONATION_HEADER))
    return errorReply(403, 'impersonation_header_forbidden', t('impersonation.header_forbidden'), { headers: privateNoStore })

  await endSupportView(request)
  const headers = new Headers(privateNoStore)
  headers.append('Set-Cookie', clearImpersonationCookie())
  return Response.json({ data: { ok: true } }, { status: 200, headers })
}
