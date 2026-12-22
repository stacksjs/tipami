import { optionalRequestUser } from '@stacksjs/auth'
import { confirmUserPassword } from '@stacksjs/auth/team-seats'
import { db } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { response } from '@stacksjs/router'
import { Storage } from '@stacksjs/storage'
import { accountHolder } from '@stacksjs/defaults/app/Actions/Account/account-request'
import action from '@stacksjs/defaults/app/Actions/Auth/DeleteAccountAction'
import { accountStillNeeded, endPaidPlans } from '../Account/close-account'
import { withoutDemoAccounts } from '../Account/demo-account-guard'
import { personalFiles } from '../Account/personal-tables'
import { supportEmail } from '../Account/support-contact'
import { t } from '../Locale/translate'

const refuse = (status: 403 | 409 | 502, code: string) =>
  response.json({ message: t(`delete_account.${code}`, { email: supportEmail() }), code }, status)

/**
 * The framework's erasure, after what only this app knows about: an order
 * still on its way, a restaurant nobody else owns, and plans that Stripe
 * would go on charging for. The tables without a model are erased inside it,
 * by `beforeUserDelete` in config/auth.ts. Refused for the shared demo
 * accounts: see app/Actions/Account/demo-account-guard.ts.
 */
export default withoutDemoAccounts({
  ...action,
  async handle(request: never) {
    const signedIn = await optionalRequestUser(request).catch(() => null)
    if (!signedIn?.id)
      return await action.handle(request)
    // A token with limited rights is refused before it can end a plan.
    const holder = await accountHolder(request, 'delete the account')
    if (holder instanceof Response)
      return holder
    const userId = holder.id
    const password = (request as { jsonBody?: { password?: unknown } }).jsonBody?.password

    // Always the password, first: whoever does not have it learns and ends
    // nothing. Somebody who only ever used Google or Apple has none they know.
    if (!await confirmUserPassword(userId, password)) {
      const linked = await db.selectFrom('social_accounts').where('user_id', '=', userId).select(['id']).executeTakeFirst()
      return linked ? refuse(409, 'no_password') : refuse(403, 'wrong_password')
    }

    const needed = await accountStillNeeded(userId)
    if (needed)
      return refuse(409, needed)
    if (!await endPaidPlans(userId))
      return refuse(502, 'plans_failed')

    const files = await personalFiles(userId)
    const erased = await action.handle(request) as Response
    if (erased.ok)
      await Promise.all(files.map(file => Storage.delete(file).catch(error => log.warn('An upload of a deleted account is still on disk', { file, error }))))
    return erased
  },
})
