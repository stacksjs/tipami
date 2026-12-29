import { Action } from '@stacksjs/actions/runtime'
import { optionalRequestUser } from '@stacksjs/auth'
import { db } from '@stacksjs/database'
import { response } from '@stacksjs/router'
import { t } from '../Locale/translate'
import { hasImpersonationCredential } from './impersonation'

/**
 * The published demo accounts belong to everybody.
 *
 * Their address and password are printed in the docs so anybody can look
 * around, which means anybody can also be signed in as one. Changing the
 * password, adding a second factor or a passkey, moving the address or
 * deleting the account would lock out every other visitor, and its sessions
 * and data export describe those visitors' devices, so the actions that do
 * those things refuse an `@tipami.test` account. Every other account reaches
 * the framework's action unchanged.
 */

const DEMO_ACCOUNT = /@tipami\.test$/i

export function isDemoAccount(email: unknown): boolean {
  return typeof email === 'string' && DEMO_ACCOUNT.test(email.trim())
}

/** The refusal for a signed-in demo account (or active support-view session), or null for everybody else. */
export async function refuseDemoAccount(request: unknown): Promise<Response | null> {
  if (hasImpersonationCredential(request))
    return response.json({ message: t('impersonation.read_only'), code: 'support_view_read_only' }, 403)

  const req = request as { user?: () => Promise<{ id?: unknown } | null | undefined> } | null | undefined
  const signedIn = await optionalRequestUser(request as never).catch(() => null)
    ?? (typeof req?.user === 'function' ? await req.user().catch(() => null) : null)
  if (!signedIn?.id)
    return null

  // Read from the row, because a request user does not always carry its address.
  const user = await db.selectFrom('users').where('id', '=', Number(signedIn.id)).select(['email']).executeTakeFirst()
  if (!isDemoAccount(user?.email))
    return null

  return response.json({ message: t('replies.demo_account_locked'), code: 'demo_account_locked' }, 403)
}

/** The framework's action, closed to the shared demo accounts. */
export function withoutDemoAccounts<T extends { name?: string, handle: (request: never) => unknown }>(action: T): Action {
  return new Action({
    ...(action as object),
    async handle(request: never) {
      return await refuseDemoAccount(request) ?? await action.handle(request)
    },
  } as never)
}
