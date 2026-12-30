import { executeSql, sql } from '@stacksjs/database/runtime'
import { originalOrderCashCents } from './adjustment-charges'

export function issueRefundForPayment(intentId: string, issueUuid: string, phase: 'processed' | 'review') {
  const statuses = phase === 'processed' ? ['refund_processing', 'refunded'] : ['refund_review', 'refund_uncertain']
  return executeSql<{
    id: number, order_id: number, status: string, approved_cents: number, stripe_refund_id: string | null,
    currency: string, wallet_restored_cents: number,
  }>(sql`
    SELECT issue.id, issue.order_id, issue.status, issue.approved_cents, issue.stripe_refund_id, payments.currency,
      COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
        WHERE restoration.order_issue_id = issue.id), 0) AS wallet_restored_cents
    FROM order_issues AS issue
    JOIN payments ON payments.order_id = issue.order_id AND payments.payment_provider = 'stripe' AND payments.transaction_id = ${intentId}
    WHERE issue.uuid = ${issueUuid} AND issue.resolution_type = 'refund' AND issue.status IN (${sql.list(statuses)})
    LIMIT 1
  `)
}

export function priorOrderRefunds(orderId: number, issueId: number) {
  return executeSql<{
    uuid: string
    status: string
    approved_cents: number
    stripe_refund_id: string | null
    reimbursed_cents: number | null
    original_stripe_refund_id: string | null
    restored: number
  }>(sql`
    SELECT issue.uuid, issue.status, issue.approved_cents, issue.stripe_refund_id,
      reimbursement.amount_cents AS reimbursed_cents, reimbursement.original_stripe_refund_id,
      COALESCE(SUM(restoration.amount_cents), 0) AS restored
    FROM order_issues AS issue
    LEFT JOIN order_wallet_restorations AS restoration ON restoration.order_issue_id = issue.id
    LEFT JOIN order_issue_reimbursements AS reimbursement ON reimbursement.order_issue_id = issue.id
    WHERE issue.order_id = ${orderId} AND issue.id <> ${issueId} AND issue.resolution_type = 'refund'
      AND issue.status IN ('refunded', 'auto_approved', 'refund_reimbursed')
    GROUP BY issue.id
  `)
}

export function originalRefundOrder(orderId: number) {
  return executeSql<{ order_id: number, order_uuid: string, currency: string, business_id: number | null, total_amount: number, checkout_wallet_cents: number }>(sql`
    SELECT orders.id AS order_id, orders.uuid AS order_uuid, orders.currency, orders.business_id, orders.checkout_wallet_cents,
      ${originalOrderCashCents} AS total_amount
    FROM orders WHERE orders.id = ${orderId}
  `)
}
