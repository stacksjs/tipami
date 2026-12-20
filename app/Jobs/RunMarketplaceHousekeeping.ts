import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { runMarketplaceHousekeeping } from '../Actions/Maintenance/housekeeping'
import { reconcileAbandonedGroupCards } from '../Actions/Order/group-abandonment'

export default new Job({
  name: 'RunMarketplaceHousekeeping',
  description: 'Expire stale waitlist notifications, abandoned group orders, uncollected surplus holds, and lapsed passes; prune old courier positions',
  tries: 2,
  backoff: 60,
  timeout: 60,

  async handle() {
    const summary = await runMarketplaceHousekeeping()
    const cards = await reconcileAbandonedGroupCards()
    if (cards.unresolved)
      log.warn('[job] Abandoned group cards still require reconciliation', cards)
    const total = cards.cancelled + cards.refunded + summary.waitlistNoShows + summary.expiredGroupOrders + summary.expiredSurplusReservations + summary.expiredMembershipPasses + summary.prunedCourierPings
    if (total > 0)
      log.info('[job] RunMarketplaceHousekeeping completed', { ...summary, cards })
  },
})
