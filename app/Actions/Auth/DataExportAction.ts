import { optionalRequestUser } from '@stacksjs/auth'
import action from '../../../storage/framework/defaults/app/Actions/Auth/DataExportAction'
import { withoutDemoAccounts } from '../Account/demo-account-guard'
import { exportPersonalTables } from '../Account/personal-tables'

/**
 * The framework's export, with the tables no model declares added under
 * `more`. Refused for the shared demo accounts: see
 * app/Actions/Account/demo-account-guard.ts.
 */
export default withoutDemoAccounts({
  ...action,
  async handle(request: never) {
    const answer = await action.handle(request) as Response
    if (!answer.ok)
      return answer
    const user = await optionalRequestUser(request)
    const more = await exportPersonalTables(Number(user?.id))
    return new Response(`${JSON.stringify({ ...await answer.json() as object, more }, null, 2)}\n`, { status: 200, headers: answer.headers })
  },
})
