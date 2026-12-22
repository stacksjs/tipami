import action from '../../../storage/framework/defaults/app/Actions/Account/UpdateProfileAction'
import { withoutDemoAccounts } from './demo-account-guard'

/** The framework's action, refused for the shared demo accounts. See app/Actions/Account/demo-account-guard.ts. */
export default withoutDemoAccounts(action)
