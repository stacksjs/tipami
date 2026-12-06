import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { runMarketplaceHousekeeping } from '../Actions/Maintenance/housekeeping'

export default new Job({
  name: 'RunMarketplaceHousekeeping',
  description: 'Expire stale waitlist notifications, abandoned group orders, uncollected surplus holds, and lapsed passes',
  tries: 2,
  backoff: 60,
  timeout: 60,

  async handle() {
    const summary = await runMarketplaceHousekeeping()
    const total = summary.waitlistNoShows + summary.expiredGroupOrders + summary.expiredSurplusReservations + summary.expiredMembershipPasses
    if (total > 0)
      log.info('[job] RunMarketplaceHousekeeping completed', summary)
  },
})
