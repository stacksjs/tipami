import type { MembershipStripe } from '../Loyalty/membership-pass'
import { db } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { accountObligations, activeFarmShares, pendingCheckouts } from '../../Queries/Account/close-account'
import { changeBilledMembership } from '../Csa/billing-state'
import { setMembershipState } from '../Csa/membership'
import { endMembershipPassNow, stripeMembershipProvider } from '../Loyalty/membership-pass'
import { KITCHEN_ACTIVE_STATUSES } from '../Order/merchant-delivery'

/**
 * Why an account cannot be deleted yet, as a `delete_account.*` key, or null
 * when it can. It has to refuse every team the framework's own action would,
 * because the paid plans are ended between the two.
 */
export async function accountStillNeeded(userId: number): Promise<string | null> {
  const [found] = await accountObligations(userId, KITCHEN_ACTIVE_STATUSES)
  if (found?.open_order)
    return 'open_order'
  if (found?.open_delivery)
    return 'open_delivery'
  if (found?.paid_box)
    return 'paid_box'
  return found?.only_owner ? 'only_owner' : null
}

/**
 * Stop everything that charges this account by itself: the Co-op Pass and
 * every farm share. Before anything is erased, because afterwards nobody
 * could tell whose subscription it was. False when Stripe could not be told,
 * and then the account stays.
 */
export async function endPaidPlans(userId: number, stripe?: MembershipStripe): Promise<boolean> {
  if (!await closeOpenCheckouts(userId, stripe))
    return false
  if (!await endMembershipPassNow(userId, stripe))
    return false

  const shares = await activeFarmShares(userId)
  for (const { id } of shares) {
    const ended = await changeBilledMembership(Number(id), '', userId, 'cancel', '') ?? await setMembershipState(Number(id), '', 'cancel', '', userId)
    if (!ended.ok) {
      log.error('A farm share could not be ended for an account being deleted', { userId, share: Number(id) })
      return false
    }
  }
  return true
}

/**
 * Close the Stripe pages this account still has open. Paid afterwards, in
 * another tab, one would start a subscription nobody could sign in to end.
 * False when Stripe could not be told, or was paid just now and has not said so here yet.
 */
async function closeOpenCheckouts(userId: number, stripe?: MembershipStripe): Promise<boolean> {
  const open = await pendingCheckouts(userId)
  for (const { id } of open) {
    try {
      const provider = stripe ?? await stripeMembershipProvider()
      const session = await provider.retrieveCheckout(id)
      if (session.status === 'complete')
        return false
      if (session.status === 'open')
        await provider.expireCheckout(id)
      await db.updateTable('csa_enrollments').set({ status: 'expired' })
        .where('stripe_checkout_id', '=', id).where('status', '=', 'pending').execute()
    }
    catch (error) {
      log.error('An open Stripe checkout could not be closed for an account being deleted', { userId, error })
      return false
    }
  }
  return true
}
