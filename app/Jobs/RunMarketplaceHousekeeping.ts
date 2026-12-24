import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { syncOverduePasses } from '../Actions/Loyalty/membership-pass'
import { runMarketplaceHousekeeping } from '../Actions/Maintenance/housekeeping'
import { reconcileAbandonedGroupCards } from '../Actions/Order/group-abandonment'
import { expireOverdueCheckouts } from '../Actions/Order/wallet-checkout'

export default new Job({
  name: 'RunMarketplaceHousekeeping',
  description: 'Expire stale waitlist notifications, abandoned group orders, unpaid checkouts, uncollected surplus holds, and lapsed passes; prune old courier positions',
  tries: 2,
  backoff: 60,
  timeout: 60,

  async handle() {
    const summary = await runMarketplaceHousekeeping()
    const cards = await reconcileAbandonedGroupCards()
    if (cards.unresolved)
      log.warn('[job] Abandoned group cards still require reconciliation', cards)
    const checkouts = await expireOverdueCheckouts()
    const passes = await syncOverduePasses()
    const total = checkouts.expired + passes.synced + cards.cancelled + cards.refunded + summary.waitlistNoShows + summary.expiredGroupOrders + summary.expiredSurplusReservations + summary.expiredMembershipPasses + summary.prunedCourierPings
    if (total > 0)
      log.info('[job] RunMarketplaceHousekeeping completed', { ...summary, cards, checkouts, passes })
  },
})
