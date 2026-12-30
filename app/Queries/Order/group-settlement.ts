import { executeSql, sql } from '@stacksjs/database/runtime'

export function matchedGroupPayments(orderId: number, groupId: number) {
  return executeSql<{ id: number, uuid: string }>(sql`
    SELECT p.id, s.uuid FROM group_order_shares s
    JOIN payments p ON p.order_id = ${orderId} AND p.transaction_id = s.stripe_payment_intent_id
      AND p.reference_number = s.uuid AND p.amount = s.amount_cents
      AND lower(p.currency) = lower(s.currency) AND p.payment_provider = 'stripe'
      AND s.member_key = 'c' || p.customer_id
    WHERE s.group_order_id = ${groupId} AND s.status = 'paid'
  `)
}
