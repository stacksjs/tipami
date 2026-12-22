import FrameworkCustomer from '@stacksjs/defaults/app/Models/commerce/Customer.ts'
import { extendModel } from '@stacksjs/orm'

/** The framework's customer, found by its account on nearly every signed-in request. */
export default extendModel(FrameworkCustomer, {
  indexes: [{ name: 'customers_user_id_index', columns: ['user_id'] }],
})
