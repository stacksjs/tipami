import { executeSql, sql } from '@stacksjs/database/runtime'
import { settledOrderPayment } from './settled-payment'

export const supportNeedsAttention = sql`status IN ('needs_review', 'refund_review', 'refund_uncertain', 'refund_failed', 'refund_settlement_review')`
export const supportProcessing = sql`status IN ('refund_pending', 'refund_processing')`

export function buyerIssueHistory(customerIds: readonly number[], orderId: number) {
  return executeSql<{ completed_orders: number, recent_30d: number, lifetime_issues: number }>(sql`
    SELECT
      (SELECT COUNT(*) FROM orders WHERE customer_id IN (${sql.list(customerIds)}) AND status = 'DELIVERED' AND id <> ${orderId}
        AND ${settledOrderPayment}) AS completed_orders,
      (SELECT COUNT(*) FROM order_issues WHERE customer_id IN (${sql.list(customerIds)}) AND created_at >= datetime('now', '-30 days')) AS recent_30d,
      (SELECT COUNT(*) FROM order_issues WHERE customer_id IN (${sql.list(customerIds)})) AS lifetime_issues
  `)
}

export function approvedIssueTotal(orderId: number) {
  return executeSql<{ paid: number }>(sql`
    SELECT COALESCE(SUM(approved_cents), 0) AS paid FROM order_issues
    WHERE order_id = ${orderId} AND status NOT IN ('rejected', 'needs_review', 'credit_superseded', 'refund_superseded')
  `)
}

export function orderIssueDetails(orderId: number) {
  return executeSql(sql`
    SELECT issue.*, COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
      WHERE restoration.order_issue_id = issue.id), 0) AS wallet_restored_cents,
      reimbursement.uuid AS reimbursement_uuid,
      reimbursement.method AS reimbursement_method,
      reimbursement.amount_cents AS reimbursement_amount_cents,
      reimbursement.currency AS reimbursement_currency,
      reimbursement.reference AS reimbursement_reference,
      reimbursement.original_stripe_refund_id AS reimbursement_original_refund_id,
      reimbursement.note AS reimbursement_note,
      reimbursement.reimbursed_at AS reimbursement_at
    FROM order_issues AS issue
    LEFT JOIN order_issue_reimbursements AS reimbursement ON reimbursement.order_issue_id = issue.id
    WHERE issue.order_id = ${orderId} ORDER BY issue.id DESC
  `)
}

export function adminIssueQueue(includeResolved: boolean, orderId?: number) {
  return executeSql(sql`
    WITH support_issues AS (
      SELECT issues.*, orders.currency, orders.status AS order_status, businesses.name AS business_name,
        COALESCE(issues.resolved_at, strftime('%Y-%m-%dT%H:%M:%fZ', issues.created_at)) AS history_at,
        EXISTS (SELECT 1 FROM order_connect_payments WHERE order_connect_payments.order_id = issues.order_id) AS connected_payment,
        (SELECT MIN(review.id) FROM order_issues AS review
          WHERE review.order_id = issues.order_id AND review.status = 'refund_settlement_review') AS settlement_review_id,
        COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
          WHERE restoration.order_issue_id = issues.id), 0) AS wallet_restored_cents,
        reimbursement.uuid AS reimbursement_uuid,
        reimbursement.method AS reimbursement_method,
        reimbursement.amount_cents AS reimbursement_amount_cents,
        reimbursement.currency AS reimbursement_currency,
        reimbursement.reference AS reimbursement_reference,
        reimbursement.original_stripe_refund_id AS reimbursement_original_refund_id,
        reimbursement.note AS reimbursement_note,
        reimbursement.reimbursed_at AS reimbursement_at,
        EXISTS (
          SELECT 1 FROM ledger_entries
          WHERE ledger_entries.order_id = issues.order_id
            AND ledger_entries.kind = 'refund'
            AND ledger_entries.external_reference = 'order-issue:' || issues.uuid
        ) AS ledger_only
      FROM order_issues AS issues
      JOIN orders ON orders.id = issues.order_id
      LEFT JOIN businesses ON businesses.id = orders.business_id
      LEFT JOIN order_issue_reimbursements AS reimbursement ON reimbursement.order_issue_id = issues.id
      ${orderId === undefined ? sql`` : sql`WHERE issues.order_id = ${orderId}`}
    ), recent_resolutions AS (
      SELECT id FROM support_issues
      WHERE ${includeResolved ? 1 : 0} = 1 AND (
        (resolved_at IS NOT NULL AND (
          status IN ('credit_issued', 'rejected')
          OR (status = 'refunded' AND (stripe_refund_id IS NOT NULL OR wallet_restored_cents > 0))
          OR (status = 'refund_reimbursed' AND reimbursement_uuid IS NOT NULL)
        ))
        ${orderId === undefined ? sql`` : sql`OR status = 'refund_superseded'`}
      )
      ORDER BY history_at DESC, id DESC ${orderId === undefined ? sql`LIMIT 20` : sql``}
    )
    SELECT *, id IN (SELECT id FROM recent_resolutions) AS recent_resolution FROM support_issues
    WHERE (${supportNeedsAttention} OR ${supportProcessing})
      OR (
        status IN ('auto_approved', 'refunded') AND resolution_type = 'refund'
        AND stripe_refund_id IS NULL AND wallet_restored_cents = 0 AND ledger_only = 1
      )
      OR id IN (SELECT id FROM recent_resolutions)
    ORDER BY recent_resolution ASC,
      CASE status WHEN 'refund_settlement_review' THEN 0 WHEN 'needs_review' THEN 1 ELSE 2 END,
      CASE WHEN recent_resolution THEN history_at END DESC,
      CASE WHEN recent_resolution THEN id END DESC, id ASC
  `)
}
