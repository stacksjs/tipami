// stacks-reviewed-default: eb7003a87edf757a
import action from '@stacksjs/defaults/app/Actions/Auth/LogoutAllAction'
import { withoutDemoAccounts } from '../Account/demo-account-guard'

/** The framework's action, refused for the shared demo accounts. See app/Actions/Account/demo-account-guard.ts. */
export default withoutDemoAccounts(action)
