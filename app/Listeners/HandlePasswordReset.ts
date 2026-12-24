import { defineListener } from '@stacksjs/events'
import { revokeDevicesOf } from '../Actions/Notify/revoke-devices'

/** The reset itself signs every device out. Their push alerts need no session, so they are stopped here. */
export default defineListener({
  listensTo: 'user:password-reset',
  handle: async ({ id }) => await revokeDevicesOf(Number(id)),
})
