import type { MembershipStripe } from '../Loyalty/membership-pass'
import { db } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { changeBilledMembership } from '../Csa/billing-state'
import { setMembershipState } from '../Csa/membership'
import { endMembershipPassNow, stripeMembershipProvider } from '../Loyalty/membership-pass'
import { KITCHEN_ACTIVE_STATUSES } from '../Order/merchant-delivery'

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ')

/**
 * Why an account cannot be deleted yet, as a `delete_account.*` key, or null
 * when it can. It has to refuse every team the framework's own action would,
 * because the paid plans are ended between the two.
 */
export async function accountStillNeeded(userId: number): Promise<string | null> {
  const [found] = await db.unsafe(`
    SELECT
      EXISTS (SELECT 1 FROM orders WHERE status IN (${list(KITCHEN_ACTIVE_STATUSES)})
        AND customer_id IN (SELECT id FROM customers WHERE user_id = ?1)) AS open_order,
      EXISTS (SELECT 1 FROM delivery_routes r INNER JOIN delivery_stops s ON s.delivery_route_id = r.id INNER JOIN orders o ON o.id = s.order_id
        WHERE o.status IN (${list(KITCHEN_ACTIVE_STATUSES)}) AND r.courier_id IN (SELECT id FROM couriers WHERE user_id = ?1)) AS open_delivery,
      EXISTS (SELECT 1 FROM csa_invoices i INNER JOIN csa_subscriptions s ON s.id = i.csa_subscription_id
        INNER JOIN csa_plans p ON p.id = s.csa_plan_id INNER JOIN businesses b ON b.id = p.business_id
        WHERE i.csa_box_id IS NULL AND b.is_partner = 1 AND b.deleted_at IS NULL
          AND s.customer_id IN (SELECT id FROM customers WHERE user_id = ?1)) AS paid_box,
      EXISTS (SELECT 1 FROM team_members mine WHERE mine.user_id = ?1 AND mine.role = 'owner'
        AND NOT EXISTS (
          SELECT 1 FROM team_members other INNER JOIN users u ON u.id = other.user_id
          WHERE other.team_id = mine.team_id AND other.user_id != ?1 AND other.role = 'owner' AND other.status = 'active' AND u.disabled_at IS NULL
        )
        AND (EXISTS (SELECT 1 FROM businesses b WHERE b.team_id = mine.team_id AND b.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM team_members staff WHERE staff.team_id = mine.team_id AND staff.user_id != ?1))) AS only_owner
  `, [userId]).execute() as unknown as Array<{ open_order: number, open_delivery: number, paid_box: number, only_owner: number }>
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

  const shares = await db.unsafe(
    `SELECT id FROM csa_subscriptions WHERE status != 'cancelled' AND customer_id IN (SELECT id FROM customers WHERE user_id = ?1)`,
    [userId],
  ).execute() as unknown as Array<{ id: number }>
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
  const open = await db.unsafe(`
    SELECT stripe_checkout_id AS id FROM csa_enrollments
    WHERE status = 'pending' AND stripe_checkout_id IS NOT NULL AND customer_id IN (SELECT id FROM customers WHERE user_id = ?1)
    UNION
    SELECT stripe_checkout_id FROM membership_passes WHERE status = 'pending' AND stripe_checkout_id IS NOT NULL AND user_id = ?1
  `, [userId]).execute() as unknown as Array<{ id: string }>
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
