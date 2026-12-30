import { executeSql, sql } from '@stacksjs/database/runtime'

export function refundSettlementReview(id: number) {
  return executeSql<{
    id: number
    uuid: string
    order_id: number
    order_uuid: string
    customer_id: number
    stripe_refund_id: string | null
    approved_cents: number
    tax_refund_cents: number
    fault_party: string
    business_id: number
    currency: string
    wallet_cents: number
  }>(sql`
    SELECT issue.id, issue.uuid, issue.order_id, issue.customer_id, issue.stripe_refund_id,
      issue.approved_cents, issue.tax_refund_cents, issue.fault_party,
      orders.uuid AS order_uuid, orders.business_id, orders.currency,
      COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
        WHERE restoration.order_issue_id = issue.id), 0) AS wallet_cents
    FROM order_issues AS issue
    JOIN orders ON orders.id = issue.order_id
    WHERE issue.id = ${id} AND issue.status = 'refund_settlement_review' AND issue.resolution_type = 'refund'
    LIMIT 1
  `)
}

export function reimbursedIssueDetails(orderId: number) {
  return executeSql<{
    order_issue_id: number
    issue_uuid: string
    original_stripe_refund_id: string
    method: string
    amount_cents: number
    currency: string
  }>(sql`
    SELECT reimbursement.order_issue_id, issue.uuid AS issue_uuid, reimbursement.original_stripe_refund_id,
      reimbursement.method, reimbursement.amount_cents, reimbursement.currency
    FROM order_issue_reimbursements AS reimbursement
    JOIN order_issues AS issue ON issue.id = reimbursement.order_issue_id
    WHERE reimbursement.order_id = ${orderId} AND issue.order_id = ${orderId} AND issue.status = 'refund_reimbursed'
    ORDER BY reimbursement.id ASC
  `)
}
