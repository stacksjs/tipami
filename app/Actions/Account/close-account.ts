import type { MembershipStripe } from '../Loyalty/membership-pass'
import { db } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { changeBilledMembership } from '../Csa/billing-state'
import { setMembershipState } from '../Csa/membership'
import { endMembershipPassNow } from '../Loyalty/membership-pass'
import { KITCHEN_ACTIVE_STATUSES } from '../Order/merchant-delivery'

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ')

/** Why an account cannot be deleted yet, as a `delete_account.*` key, or null when it can. */
export async function accountStillNeeded(userId: number): Promise<string | null> {
  const [found] = await db.unsafe(`
    SELECT
      EXISTS (SELECT 1 FROM orders WHERE status IN (${list(KITCHEN_ACTIVE_STATUSES)})
        AND customer_id IN (SELECT id FROM customers WHERE user_id = ?1)) AS open_order,
      EXISTS (SELECT 1 FROM delivery_routes r INNER JOIN delivery_stops s ON s.delivery_route_id = r.id INNER JOIN orders o ON o.id = s.order_id
        WHERE o.status IN (${list(KITCHEN_ACTIVE_STATUSES)}) AND r.courier_id IN (SELECT id FROM couriers WHERE user_id = ?1)) AS open_delivery,
      EXISTS (SELECT 1 FROM businesses b INNER JOIN team_members mine ON mine.team_id = b.team_id AND mine.user_id = ?1 AND mine.role = 'owner'
        WHERE b.deleted_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM team_members other WHERE other.team_id = b.team_id AND other.user_id != ?1 AND other.role = 'owner' AND other.status = 'active'
        )) AS only_owner
  `, [userId]).execute() as unknown as Array<{ open_order: number, open_delivery: number, only_owner: number }>
  if (found?.open_order)
    return 'open_order'
  if (found?.open_delivery)
    return 'open_delivery'
  return found?.only_owner ? 'only_owner' : null
}

/**
 * Stop everything that charges this account by itself: the Co-op Pass and
 * every farm share. Before anything is erased, because afterwards nobody
 * could tell whose subscription it was. False when Stripe could not be told,
 * and then the account stays.
 */
export async function endPaidPlans(userId: number, stripe?: MembershipStripe): Promise<boolean> {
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
