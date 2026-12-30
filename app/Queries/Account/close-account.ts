import { executeSql, sql } from '@stacksjs/database/runtime'

export function accountObligations(userId: number, statuses: readonly string[]) {
  return executeSql<{ open_order: number, open_delivery: number, paid_box: number, only_owner: number }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM orders WHERE status IN (${sql.list(statuses)})
        AND customer_id IN (SELECT id FROM customers WHERE user_id = ${userId})) AS open_order,
      EXISTS (SELECT 1 FROM delivery_routes r INNER JOIN delivery_stops s ON s.delivery_route_id = r.id INNER JOIN orders o ON o.id = s.order_id
        WHERE o.status IN (${sql.list(statuses)}) AND r.courier_id IN (SELECT id FROM couriers WHERE user_id = ${userId})) AS open_delivery,
      EXISTS (SELECT 1 FROM csa_invoices i INNER JOIN csa_subscriptions s ON s.id = i.csa_subscription_id
        INNER JOIN csa_plans p ON p.id = s.csa_plan_id INNER JOIN businesses b ON b.id = p.business_id
        WHERE i.csa_box_id IS NULL AND b.is_partner = 1 AND b.deleted_at IS NULL
          AND s.customer_id IN (SELECT id FROM customers WHERE user_id = ${userId})) AS paid_box,
      EXISTS (SELECT 1 FROM team_members mine WHERE mine.user_id = ${userId} AND mine.role = 'owner'
        AND NOT EXISTS (
          SELECT 1 FROM team_members other INNER JOIN users u ON u.id = other.user_id
          WHERE other.team_id = mine.team_id AND other.user_id != ${userId} AND other.role = 'owner' AND other.status = 'active' AND u.disabled_at IS NULL
        )
        AND (EXISTS (SELECT 1 FROM businesses b WHERE b.team_id = mine.team_id AND b.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM team_members staff WHERE staff.team_id = mine.team_id AND staff.user_id != ${userId}))) AS only_owner
  `)
}

export function activeFarmShares(userId: number) {
  return executeSql<{ id: number }>(sql`SELECT id FROM csa_subscriptions WHERE status != 'cancelled' AND customer_id IN (SELECT id FROM customers WHERE user_id = ${userId})`)
}

export function pendingCheckouts(userId: number) {
  return executeSql<{ id: string }>(sql`
    SELECT stripe_checkout_id AS id FROM csa_enrollments
    WHERE status = 'pending' AND stripe_checkout_id IS NOT NULL AND customer_id IN (SELECT id FROM customers WHERE user_id = ${userId})
    UNION
    SELECT stripe_checkout_id FROM membership_passes WHERE status = 'pending' AND stripe_checkout_id IS NOT NULL AND user_id = ${userId}
  `)
}
