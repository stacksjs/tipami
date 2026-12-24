import FrameworkCustomer from '@stacksjs/defaults/app/Models/commerce/Customer.ts'
import { extendModel } from '@stacksjs/orm'

/**
 * The framework's customer, found by its account on nearly every signed-in request.
 *
 * Its generated API is for administrators. The inherited one let any account
 * create a customer under an address of its choosing, and Tipami recognises a
 * buyer by that address (see `Visitor/identity.ts`).
 */
export default extendModel(FrameworkCustomer, {
  traits: {
    useApi: { uri: 'customers', middleware: ['auth', 'role:admin'] },
  },
  indexes: [{ name: 'customers_user_id_index', columns: ['user_id'] }],
})
