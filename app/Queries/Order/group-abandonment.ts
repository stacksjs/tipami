import { executeSql, sql } from '@stacksjs/database/runtime'

export type Share = {
  id: number
  uuid: string
  group_order_id: number
  stripe_payment_intent_id: string
  amount_cents: number
  currency: string
  paid_at: string | null
}

export const unplacedGroupPaymentRows = sql`
  FROM group_orders g
  JOIN businesses b ON b.id = g.business_id
  JOIN group_checkouts c ON c.group_order_id = g.id
  JOIN group_order_shares s ON s.group_order_id = g.id
  WHERE g.payment_mode = 'split' AND g.status IN ('locked', 'cancelled')
    AND NOT EXISTS (SELECT 1 FROM orders WHERE group_order_id = g.id)
  GROUP BY g.id, s.currency
  HAVING SUM(CASE WHEN s.status = 'paid' THEN s.amount_cents ELSE 0 END) > 0
    OR COUNT(*) FILTER (WHERE s.status = 'pending' AND s.stripe_payment_intent_id IS NOT NULL) > 0
`

export function abandonedCardShares() {
  return executeSql<Share>(sql`
    SELECT s.* FROM group_order_shares s
    JOIN group_orders g ON g.id = s.group_order_id
    WHERE g.status = 'cancelled' AND g.payment_mode = 'split'
      AND s.status IN ('paid', 'pending') AND s.stripe_payment_intent_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM orders WHERE group_order_id = g.id)
      AND NOT EXISTS (SELECT 1 FROM payments WHERE transaction_id = s.stripe_payment_intent_id)
    ORDER BY julianday(s.updated_at), s.id LIMIT 10
  `)
}

// A paid group can have no order number yet. Never return the invitation,
// checkout JSON, diner identities or provider references to the dashboard.
export function unplacedGroupPayments() {
  return executeSql<{
    groupId: number
    businessName: string
    currency: string
    placeBy: string
    timeZone: string | null
    totalShares: number
    paidShares: number
    paidCents: number
    unconfirmedCents: number
    pendingCardCents: number
    pendingCards: number
    state: 'cancelled' | 'expired' | 'ready' | 'waiting'
  }>(sql`
    SELECT g.id AS groupId, b.name AS businessName, s.currency,
      json_extract(c.checkout, '$.placeBy') AS placeBy,
      json_extract(c.checkout, '$.timeZone') AS timeZone,
      COUNT(*) AS totalShares,
      COUNT(*) FILTER (WHERE s.status = 'paid') AS paidShares,
      SUM(CASE WHEN s.status = 'paid' THEN s.amount_cents ELSE 0 END) AS paidCents,
      SUM(CASE WHEN s.status = 'pending' THEN s.amount_cents ELSE 0 END) AS unconfirmedCents,
      SUM(CASE WHEN s.status = 'pending' AND s.stripe_payment_intent_id IS NOT NULL THEN s.amount_cents ELSE 0 END) AS pendingCardCents,
      COUNT(*) FILTER (WHERE s.status = 'pending' AND s.stripe_payment_intent_id IS NOT NULL) AS pendingCards,
      CASE WHEN g.status = 'cancelled' THEN 'cancelled'
           WHEN julianday(json_extract(c.checkout, '$.placeBy')) < julianday('now') THEN 'expired'
           WHEN COUNT(*) FILTER (WHERE s.status != 'paid') = 0 THEN 'ready'
           ELSE 'waiting' END AS state
    ${unplacedGroupPaymentRows}
    ORDER BY g.status = 'cancelled' DESC, placeBy, g.id
  `)
}
