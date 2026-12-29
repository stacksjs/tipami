import type { ImpersonationSession } from '@stacksjs/auth'
import {
  createDatabaseImpersonationStore,
  createImpersonationService,
  findToken,
  IMPERSONATION_HEADER,
  recordPrivilegedAccess,
  requestToken,
  shouldSecureAuthCookie,
} from '@stacksjs/auth'
import { assignRole, hasFreshRole } from '@stacksjs/auth/rbac'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database'
import { log } from '@stacksjs/logging'
import { businessesFor, courierFor, isAdmin, viewerFor } from './access'
import type { Viewer } from './access'

/**
 * Audited read-only support viewing ("View as restaurant or user") built on
 * Stacks' native `@stacksjs/auth` impersonation engine (`auth_impersonations`
 * + hash-chained `auth_privileged_audits`).
 *
 * Security invariants:
 * - Actor must hold a verified email, Tipami's `admin` (`web`) role, and
 *   Stacks' fresh `super-admin` (`platform`) role (never cached).
 * - Preserves the admin's original `auth-token` HttpOnly cookie; stores the
 *   15-minute revocable support credential in `stacks_impersonation` (matching
 *   Stacks' built-in `ImpersonationStatusAction` and `StopImpersonationAction`).
 * - Strictly read-only (`GET` only; every write method is rejected).
 * - Rejects self-impersonation, nested impersonation, disabled/erased users,
 *   and impersonating fellow administrators.
 */

export const IMPERSONATION_COOKIE = 'stacks_impersonation'
export const IMPERSONATION_MAX_AGE_SECONDS = 15 * 60
export const PLATFORM_GUARD = 'platform'
export const SUPPORT_VIEW_ROLE = 'super-admin'

export interface ActiveImpersonation {
  active: true
  sessionId: string
  actorId: number
  actorName: string
  actorEmail: string
  subjectId: number
  subjectName: string
  subjectEmail: string
  reason: string
  expiresAt: number
}

export interface ImpersonatableAccount {
  id: number
  name: string
  email: string
  role: string
  roles: string[]
  businesses: Array<{ id: number, slug: string, name: string, type: string, city: string }>
  courier: { id: number, name: string } | null
  landingPath: string
}

/**
 * Policy callback for `config/auth.ts` (`auth.impersonation.eligible`).
 * Fails closed on missing, disabled, or erased accounts.
 */
export async function isImpersonationAccountEligible(userId: number): Promise<boolean> {
  if (!Number.isSafeInteger(userId) || userId <= 0)
    return false
  try {
    const row = await db.selectFrom('users')
      .select(['id', 'email', 'disabled_at'])
      .where('id', '=', userId)
      .executeTakeFirst() as { id?: unknown, email?: unknown, disabled_at?: unknown } | undefined
    if (!row?.id || row.disabled_at)
      return false
    const email = String(row.email ?? '').trim().toLowerCase()
    return email.length > 0 && !email.startsWith('erased-')
  }
  catch {
    return false
  }
}

/**
 * Policy callback for `config/auth.ts` (`auth.impersonation.workspaceId`).
 * Resolves the viewed account's primary operated business (or user id) from
 * the database so audit records are never derived from client input.
 */
export async function resolveImpersonationWorkspaceId(_request: Request, subjectId: number): Promise<string | null> {
  if (!Number.isSafeInteger(subjectId) || subjectId <= 0)
    return null
  try {
    const viewer = await viewerFor(subjectId)
    if (!viewer)
      return null
    const businesses = await businessesFor(viewer)
    if (businesses.length > 0)
      return `business:${businesses[0]!.slug}`
    const courier = await courierFor(viewer)
    if (courier)
      return `courier:${courier.id}`
    return `user:${subjectId}`
  }
  catch {
    return null
  }
}

/** Whether this account currently holds verified email + Tipami admin + fresh Stacks platform super-admin. */
export async function canImpersonateUsers(userId: unknown): Promise<boolean> {
  const id = Number(userId)
  if (!Number.isSafeInteger(id) || id <= 0)
    return false
  if (config.auth?.impersonation?.enabled !== true)
    return false
  try {
    const userRow = await db.selectFrom('users')
      .select(['id', 'email_verified_at', 'disabled_at'])
      .where('id', '=', id)
      .executeTakeFirst() as { id?: unknown, email_verified_at?: unknown, disabled_at?: unknown } | undefined
    if (!userRow?.id || !userRow.email_verified_at || userRow.disabled_at)
      return false
    const viewer = await viewerFor(id)
    if (!isAdmin(viewer))
      return false
    return await hasFreshRole(id, SUPPORT_VIEW_ROLE, PLATFORM_GUARD)
      && await isImpersonationAccountEligible(id)
  }
  catch (error) {
    log.warn(`[impersonation] authority check failed for user ${id}: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** Grants the Stacks native `super-admin` (`platform`) role to an admin account. */
export async function grantSupportViewRole(userId: number, now = new Date()): Promise<void> {
  const stamp = now.toISOString()
  await db.unsafe(
    'INSERT OR IGNORE INTO roles(name, guard_name, created_at, updated_at) VALUES (?, ?, ?, ?)',
    [SUPPORT_VIEW_ROLE, PLATFORM_GUARD, stamp, stamp],
  )
  await assignRole({ id: userId }, SUPPORT_VIEW_ROLE, PLATFORM_GUARD)
}

export function impersonationCookie(credential: string, expiresAtMs: number): string {
  const maxAge = Math.max(1, Math.min(IMPERSONATION_MAX_AGE_SECONDS, Math.ceil((expiresAtMs - Date.now()) / 1000)))
  const secure = shouldSecureAuthCookie() ? '; Secure' : ''
  return `${IMPERSONATION_COOKIE}=${encodeURIComponent(credential)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`
}

export function clearImpersonationCookie(): string {
  const secure = shouldSecureAuthCookie() ? '; Secure' : ''
  return `${IMPERSONATION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`
}

function readCookieValue(cookieHeader: string, name: string): string | null {
  let found: string | null = null
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=')
    if (index === -1)
      continue
    if (part.slice(0, index).trim() !== name)
      continue
    try {
      const value = decodeURIComponent(part.slice(index + 1).trim())
      if (value.length > 0)
        found = value
    }
    catch {
      return null
    }
  }
  return found
}

/** Read any impersonation credential from header or HttpOnly cookie. */
export function readImpersonationCredential(request: unknown): string | null {
  const req = request as { headers?: Headers | Record<string, string | undefined> | null } | null | undefined
  if (!req?.headers)
    return null
  const getHeader = (name: string): string => {
    if (typeof (req.headers as Headers).get === 'function')
      return (req.headers as Headers).get(name) ?? ''
    const record = req.headers as Record<string, string | undefined>
    return record[name] ?? record[name.toLowerCase()] ?? ''
  }
  const fromHeader = getHeader(IMPERSONATION_HEADER).trim()
  if (fromHeader)
    return fromHeader
  const cookieHeader = getHeader('cookie')
  return cookieHeader ? readCookieValue(cookieHeader, IMPERSONATION_COOKIE) : null
}

/** Fast check for whether the request carries an impersonation credential. */
export function hasImpersonationCredential(request: unknown): boolean {
  return readImpersonationCredential(request) !== null
}

interface ParentSession {
  tokenId: string
  actorId: number
  actorName: string
  actorEmail: string
}

async function resolveParentSession(request: Pick<Request, 'headers'>): Promise<ParentSession | null> {
  const authorization = request.headers.get('authorization')
  const plain = authorization !== null
    ? (/^Bearer\s+(\S+)$/i.exec(authorization.trim())?.[1] ?? '')
    : (requestToken(request) ?? '')
  if (!plain)
    return null

  const tokenRow = await findToken(plain).catch(() => null)
  if (!tokenRow?.id || tokenRow.revoked || (tokenRow.subjectType && tokenRow.subjectType !== 'users'))
    return null
  if (tokenRow.expiresAt && new Date(tokenRow.expiresAt).getTime() <= Date.now())
    return null
  if (tokenRow.scopes.length > 0 && !tokenRow.scopes.includes('*') && !tokenRow.scopes.includes('api'))
    return null

  const actorId = Number(tokenRow.userId)
  if (!Number.isSafeInteger(actorId) || actorId <= 0)
    return null

  const { passwordChangePending } = await import('@stacksjs/auth/password-change')
  if (await passwordChangePending(actorId).catch(() => false))
    return null

  const actorRow = await db.selectFrom('users')
    .select(['id', 'name', 'email'])
    .where('id', '=', actorId)
    .executeTakeFirst() as { id?: unknown, name?: unknown, email?: unknown } | undefined
  if (!actorRow?.id)
    return null

  return {
    tokenId: String(tokenRow.id),
    actorId,
    actorName: String(actorRow.name ?? ''),
    actorEmail: String(actorRow.email ?? ''),
  }
}

export interface ResolvedSupportView {
  session: ImpersonationSession
  viewer: Viewer
  impersonation: ActiveImpersonation
}

/**
 * Per-request memoization so multiple identity checks (`viewerOf`,
 * `signedInUserId`, `impersonationOf`) on the same HTTP request never append
 * duplicate audit entries.
 */
const requestCache = new WeakMap<object, Promise<ResolvedSupportView | null>>()

/**
 * Resolves an active support-view credential for a `GET` request via Stacks'
 * native `createImpersonationService().resolve(...)`, atomically recording
 * the access in `auth_privileged_audits`.
 */
export function resolveSupportView(request: Pick<Request, 'headers'> & { method?: string, url?: string }): Promise<ResolvedSupportView | null> {
  const cached = requestCache.get(request as object)
  if (cached)
    return cached

  const pending = (async (): Promise<ResolvedSupportView | null> => {
    const credential = readImpersonationCredential(request)
    if (!credential)
      return null

    const method = String(request.method ?? 'GET').toUpperCase()
    if (method !== 'GET')
      return null

    const policy = config.auth?.impersonation
    if (policy?.enabled !== true || typeof policy.eligible !== 'function')
      return null

    const parent = await resolveParentSession(request)
    if (!parent)
      return null

    let pathname = '/'
    try {
      pathname = request.url ? new URL(request.url, 'http://localhost').pathname : '/'
    }
    catch {
      pathname = '/'
    }

    try {
      const service = createImpersonationService(createDatabaseImpersonationStore(), {
        async currentActor() {
          return null
        },
        async mayImpersonate(expectedActor, expectedSession, subjectId) {
          if (expectedActor !== parent.actorId || expectedSession !== parent.tokenId)
            return false
          if (!await canImpersonateUsers(parent.actorId))
            return false
          if (!await policy.eligible(subjectId))
            return false
          const subjectViewer = await viewerFor(subjectId)
          return Boolean(subjectViewer) && !isAdmin(subjectViewer)
        },
        async workspaceId(subjectId) {
          return await resolveImpersonationWorkspaceId(new Request(`https://tipami.org${pathname}`), subjectId)
        },
      })

      const session = await service.resolve(credential, { method: 'GET', path: pathname })
      if (!session)
        return null

      const viewer = await viewerFor(session.subjectId)
      if (!viewer || isAdmin(viewer))
        return null

      return {
        session,
        viewer,
        impersonation: {
          active: true,
          sessionId: session.id,
          actorId: parent.actorId,
          actorName: parent.actorName,
          actorEmail: parent.actorEmail,
          subjectId: viewer.id,
          subjectName: viewer.name,
          subjectEmail: viewer.email,
          reason: session.reason,
          expiresAt: session.expiresAt,
        },
      }
    }
    catch (error) {
      log.warn(`[impersonation] support-view resolution failed: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  })()

  requestCache.set(request as object, pending)
  return pending
}

/**
 * Starts a native 15-minute revocable support-view session for an authenticated
 * platform super-admin.
 */
export async function startSupportView(
  request: Pick<Request, 'headers'>,
  subjectId: number,
  reason: string,
): Promise<{ credential: string, session: ImpersonationSession, subject: Viewer, landingPath: string }> {
  if (hasImpersonationCredential(request))
    throw new Error('Exit your current support view before switching accounts.')

  const parent = await resolveParentSession(request)
  if (!parent || !await canImpersonateUsers(parent.actorId))
    throw new Error('Impersonation is not authorized.')

  const subjectViewer = await viewerFor(subjectId)
  if (!subjectViewer || subjectViewer.id === parent.actorId || isAdmin(subjectViewer))
    throw new Error('Select an eligible non-admin account to view.')

  const policy = config.auth?.impersonation
  const service = createImpersonationService(createDatabaseImpersonationStore(), {
    async currentActor() {
      return { userId: parent.actorId, sessionId: parent.tokenId, impersonating: false }
    },
    async mayImpersonate(expectedActor, expectedSession, targetId) {
      return expectedActor === parent.actorId
        && expectedSession === parent.tokenId
        && policy?.enabled === true
        && typeof policy.eligible === 'function'
        && await canImpersonateUsers(parent.actorId)
        && await policy.eligible(targetId)
        && !isAdmin(await viewerFor(targetId))
    },
    async workspaceId(targetId) {
      return await resolveImpersonationWorkspaceId(new Request('https://tipami.org/admin'), targetId)
    },
  })

  const grant = await service.start(subjectId, reason)
  const landingPath = await landingPathFor(subjectViewer)
  return { credential: grant.credential, session: grant.session, subject: subjectViewer, landingPath }
}

/**
 * Ends an active support-view session using the initiating administrator's
 * parent session token, recording the `ended` transition in the audit chain.
 */
export async function endSupportView(request: Pick<Request, 'headers'>): Promise<boolean> {
  const credential = readImpersonationCredential(request)
  if (!credential)
    return false
  const parent = await resolveParentSession(request)
  if (!parent)
    return false
  try {
    const service = createImpersonationService(createDatabaseImpersonationStore(), {
      async currentActor() {
        return { userId: parent.actorId, sessionId: parent.tokenId, impersonating: false }
      },
      async mayImpersonate() {
        return false
      },
    })
    await service.end(credential)
    return true
  }
  catch (error) {
    log.warn(`[impersonation] failed to end support view: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** Pick the most logical landing screen for the viewed account. */
export async function landingPathFor(viewer: Viewer): Promise<string> {
  const businesses = await businessesFor(viewer)
  if (businesses.length === 1) {
    const business = businesses[0]!
    if (viewer.roles.includes('merchant') || viewer.roles.includes('farmer'))
      return `/manage?business=${encodeURIComponent(business.slug)}`
    if (viewer.roles.includes('kitchen'))
      return `/kitchen?business=${encodeURIComponent(business.slug)}`
  }
  if (businesses.length > 1)
    return '/account'

  const courier = await courierFor(viewer)
  if (courier)
    return `/courier?courier=${courier.id}`

  return '/account'
}

const ROLE_ORDER = ['merchant', 'farmer', 'kitchen', 'courier', 'demo-operator', 'customer']

/**
 * Lists all eligible non-admin accounts that an admin can open in support view,
 * grouped logically (restaurants/merchants & farms first, then kitchens,
 * couriers, and customers) and searchable by business name, user name, email,
 * or role.
 */
export async function listImpersonatableUsers(actorId: number, query = ''): Promise<ImpersonatableAccount[]> {
  if (!await canImpersonateUsers(actorId))
    return []

  await recordPrivilegedAccess(actorId, 'admin.impersonation.list')

  const rows = await db.selectFrom('users')
    .select(['id', 'name', 'email', 'disabled_at'])
    .where('id', '!=', actorId)
    .where('disabled_at', 'is', null)
    .orderBy('id', 'asc')
    .execute() as Array<{ id: unknown, name: unknown, email: unknown, disabled_at: unknown }>

  const needle = query.trim().toLowerCase()
  const accounts: ImpersonatableAccount[] = []

  for (const row of rows) {
    const email = String(row.email ?? '').trim()
    if (!email || email.toLowerCase().startsWith('erased-'))
      continue
    const viewer = await viewerFor(Number(row.id))
    if (!viewer || isAdmin(viewer))
      continue

    const [businesses, courier] = await Promise.all([
      businessesFor(viewer),
      courierFor(viewer),
    ])

    const primaryRole = ROLE_ORDER.find(role => viewer.roles.includes(role as never)) ?? viewer.roles[0] ?? 'customer'
    const landingPath = businesses.length === 1
      ? ((viewer.roles.includes('merchant') || viewer.roles.includes('farmer'))
          ? `/manage?business=${encodeURIComponent(businesses[0]!.slug)}`
          : viewer.roles.includes('kitchen')
            ? `/kitchen?business=${encodeURIComponent(businesses[0]!.slug)}`
            : '/account')
      : businesses.length > 1
        ? '/account'
        : courier
          ? `/courier?courier=${courier.id}`
          : '/account'

    if (needle) {
      const haystack = [
        viewer.name,
        viewer.email,
        primaryRole,
        ...viewer.roles,
        ...businesses.map(b => `${b.name} ${b.city} ${b.type}`),
        courier?.name ?? '',
      ].join(' ').toLowerCase()
      if (!haystack.includes(needle))
        continue
    }

    accounts.push({
      id: viewer.id,
      name: viewer.name,
      email: viewer.email,
      role: primaryRole,
      roles: viewer.roles,
      businesses: businesses.map(b => ({ id: b.id, slug: b.slug, name: b.name, type: b.type, city: b.city })),
      courier,
      landingPath,
    })
  }

  return accounts.sort((a, b) => {
    const aOrder = ROLE_ORDER.indexOf(a.role)
    const bOrder = ROLE_ORDER.indexOf(b.role)
    const rankDiff = (aOrder === -1 ? 99 : aOrder) - (bOrder === -1 ? 99 : bOrder)
    if (rankDiff !== 0)
      return rankDiff
    const aLabel = a.businesses[0]?.name ?? a.name
    const bLabel = b.businesses[0]?.name ?? b.name
    return aLabel.localeCompare(bLabel)
  })
}
