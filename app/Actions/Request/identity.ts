import type { Viewer } from '../Account/access'
import type { ActiveImpersonation } from '../Account/impersonation'
import { courierFor, viewerFor } from '../Account/access'
import { hasImpersonationCredential, resolveSupportView } from '../Account/impersonation'

/** The anonymous visitor token a browser or app sends in `X-Visitor`. */
export function visitorOf(request: any): string {
  return String(request?.headers?.get?.('x-visitor') ?? request?.headers?.['x-visitor'] ?? '')
}

/** Who is buying: the visitor token, and the signed-in user when there is one. */
export function buyerOf(request: any, userId: number | null): { visitorToken: string, userId: number | null } {
  return { visitorToken: visitorOf(request), userId }
}

/**
 * The real underlying signed-in account, ignoring any active support-view
 * cookie. Used strictly by the admin impersonation start/stop/list endpoints.
 */
export async function rawParentUserId(request: Pick<Request, 'headers'>): Promise<number | null> {
  const authorization = request.headers.get('authorization')
  if (authorization !== null)
    return await userIdFromBearer(authorization)

  const { requestToken } = await import('@stacksjs/auth')
  return await userIdFromAccessToken(requestToken(request) ?? '')
}

/** Active audited support-view metadata for this `GET` request, if any. */
export async function impersonationOf(request: Pick<Request, 'headers'> & { method?: string, url?: string }): Promise<ActiveImpersonation | null> {
  if (!hasImpersonationCredential(request))
    return null
  const resolved = await resolveSupportView(request)
  return resolved?.impersonation ?? null
}

export async function viewerOf(request: Pick<Request, 'headers'> & { method?: string, url?: string }): Promise<Viewer | null> {
  if (hasImpersonationCredential(request)) {
    const resolved = await resolveSupportView(request)
    return resolved?.viewer ?? null
  }

  const authorization = request.headers.get('authorization')
  if (authorization !== null)
    return await viewerFor(await userIdFromBearer(authorization))

  const { optionalRequestUser, requestToken } = await import('@stacksjs/auth')
  const token = requestToken(request)
  if (token && !await userIdFromAccessToken(token))
    return null

  const user = await optionalRequestUser(request)
  if (!user || (typeof user.id === 'string' && !/^[1-9]\d*$/.test(user.id)))
    return null
  const userId = Number(user.id)
  return Number.isSafeInteger(userId) && userId > 0 ? await viewerFor(userId) : null
}

/**
 * The signed-in user, from a bearer (the native apps) or from the HttpOnly
 * `auth-token` cookie a browser sign-in sets. A request that carries an
 * Authorization header is judged by that header alone.
 *
 * When a support-view credential is present, `GET` requests resolve to the
 * viewed subject and non-`GET` requests fail closed (`null`).
 */
export async function signedInUserId(request: Pick<Request, 'headers'> & { method?: string, url?: string }): Promise<number | null> {
  if (hasImpersonationCredential(request)) {
    const resolved = await resolveSupportView(request)
    return resolved?.viewer.id ?? null
  }

  const { requestToken } = await import('@stacksjs/auth')
  return await userIdFromAccessToken(requestToken(request) ?? '')
}

/** Whether the courier in the path is the courier this user is. */
export async function isThisCourier(viewer: Viewer | null, courierId: number): Promise<boolean> {
  const courier = await courierFor(viewer)

  return courier ? courier.id === Number(courierId) : false
}

/**
 * Resolve a bearer token to a user.
 *
 * Handed to the framework's `findToken`, which hashes the plain text before
 * looking it up. The first version of this queried `oauth_access_tokens` by
 * the token as sent and matched nothing, because what is stored is a hash -
 * failing closed, but for the wrong reason and in a way that would have
 * quietly stayed broken.
 */
function userIdFromBearer(header: string): Promise<number | null> {
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return userIdFromAccessToken(match?.[1] ?? '')
}

async function userIdFromAccessToken(plain: string): Promise<number | null> {
  if (!plain)
    return null

  const { findToken } = await import('@stacksjs/auth')
  const token = await findToken(plain).catch(() => null)

  if (!token || token.revoked || (token.subjectType && token.subjectType !== 'users'))
    return null

  if (token.expiresAt && new Date(token.expiresAt).getTime() < Date.now())
    return null

  // Enforce PAT ability scopes: narrow scoped tokens must not inherit full API privileges.
  const scopes = token.scopes
  if (scopes.length > 0 && !scopes.includes('*') && !scopes.includes('api'))
    return null

  const userId = Number(token.userId)
  const { passwordChangePending } = await import('@stacksjs/auth/password-change')
  if (await passwordChangePending(userId).catch(() => false))
    return null

  return userId
}
