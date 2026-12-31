// stacks-reviewed-default: 3fb0f10683b06582
import action from '@stacksjs/defaults/app/Actions/Auth/CreateTokenAction'
import { withoutDemoAccounts } from '../Account/demo-account-guard'

/** The framework's action, refused for the shared demo accounts. See app/Actions/Account/demo-account-guard.ts. */
export default withoutDemoAccounts(action)
