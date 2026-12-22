import action from '../../../storage/framework/defaults/app/Actions/Auth/RegenerateTwoFactorRecoveryCodesAction'
import { withoutDemoAccounts } from '../Account/demo-account-guard'

/** The framework's action, refused for the shared demo accounts. See app/Actions/Account/demo-account-guard.ts. */
export default withoutDemoAccounts(action)
