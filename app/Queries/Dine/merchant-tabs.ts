import { executeSql, sql } from '@stacksjs/database/runtime'

interface MerchantTab extends Record<string, unknown> {
  id: number
  tableName: string
  status: 'open' | 'awaiting_payment' | 'closed'
  rounds: number
  totalCents: number
  paidCents: number
  outsideCents: number
  currency: string
  canCloseEmpty: number
}

export function merchantTabTotals(slug: string) {
  return executeSql<MerchantTab>(sql`
    WITH venue AS (
      SELECT businesses.id, markets.currency
      FROM businesses LEFT JOIN markets ON markets.id = businesses.market_id
      WHERE businesses.slug = ${slug} AND businesses.deleted_at IS NULL AND businesses.is_partner = 1
    ), recent_closed AS (
      SELECT tabs.id FROM tabs JOIN venue ON venue.id = tabs.business_id
      WHERE tabs.status = 'closed'
      ORDER BY tabs.closed_at DESC, tabs.id DESC LIMIT 12
    ), visible AS (
      SELECT tabs.*, venue.currency AS market_currency
      FROM tabs JOIN venue ON venue.id = tabs.business_id
      WHERE tabs.status IN ('open', 'awaiting_payment') OR tabs.id IN (SELECT id FROM recent_closed)
    ), rounds AS (
      SELECT orders.tab_id,
        MIN(CASE WHEN orders.status NOT IN ('CANCELLED', 'REFUNDED') THEN orders.currency END) AS currency,
        SUM(CASE WHEN orders.status NOT IN ('CANCELLED', 'REFUNDED') THEN 1 ELSE 0 END) AS active_rounds,
        SUM(CASE WHEN orders.status NOT IN ('CANCELLED', 'REFUNDED') THEN orders.total_amount ELSE 0 END) AS total
      FROM orders JOIN visible ON visible.id = orders.tab_id GROUP BY orders.tab_id
    ), shares AS (
      SELECT dine_tab_shares.tab_id, MIN(dine_tab_shares.currency) AS currency,
        SUM(CASE WHEN dine_tab_shares.closed_outside IS NOT NULL THEN dine_tab_shares.amount_cents ELSE 0 END) AS outside
      FROM dine_tab_shares JOIN visible ON visible.id = dine_tab_shares.tab_id GROUP BY dine_tab_shares.tab_id
    )
    SELECT visible.id, tables.label AS tableName, visible.status, COALESCE(rounds.active_rounds, 0) AS rounds,
      CASE WHEN visible.status = 'open' THEN COALESCE(rounds.total, 0) ELSE visible.total_cents END AS totalCents,
      visible.paid_cents AS paidCents, COALESCE(shares.outside, 0) AS outsideCents,
      LOWER(COALESCE(shares.currency, rounds.currency, visible.market_currency, 'usd')) AS currency,
      visible.status = 'open' AND COALESCE(rounds.active_rounds, 0) = 0 AND shares.tab_id IS NULL AS canCloseEmpty
    FROM visible
    JOIN tables ON tables.id = visible.table_id AND tables.business_id = visible.business_id
    LEFT JOIN rounds ON rounds.tab_id = visible.id
    LEFT JOIN shares ON shares.tab_id = visible.id
    ORDER BY CASE visible.status WHEN 'awaiting_payment' THEN 0 WHEN 'open' THEN 1 ELSE 2 END,
      COALESCE(visible.closed_at, visible.opened_at) DESC, visible.id DESC
  `)
}

export function abandonEmptyTab(id: number, slug: string, now: string) {
  return executeSql<{ id: number }>(sql`
    UPDATE tabs SET status = 'abandoned', closed_at = ${now}, updated_at = ${now}
    WHERE id = ${id} AND status = 'open'
      AND EXISTS (
        SELECT 1 FROM businesses
        WHERE businesses.id = tabs.business_id AND businesses.slug = ${slug}
          AND businesses.deleted_at IS NULL AND businesses.is_partner = 1
      )
      AND NOT EXISTS (SELECT 1 FROM orders WHERE orders.tab_id = tabs.id AND orders.status NOT IN ('CANCELLED', 'REFUNDED'))
      AND NOT EXISTS (SELECT 1 FROM dine_tab_shares WHERE dine_tab_shares.tab_id = tabs.id)
    RETURNING id
  `)
}
