import type { OrderIssueRecord } from '../../app/Actions/Order/issues'

type RefundIssue = Pick<OrderIssueRecord, 'status' | 'approvedCents' | 'refundConfirmed' | 'walletRestoredCents'>
  & Partial<Pick<OrderIssueRecord, 'reimbursement'>>

export const pendingRefundRefreshMs = 15_000
export const confirmedRefundRefreshMs = 60_000

export function supportCardRefundUnderReview(issue: RefundIssue): number {
  const { approvedCents, walletRestoredCents } = issue
  if (issue.status !== 'refund_settlement_review' || !Number.isSafeInteger(approvedCents)
    || !Number.isSafeInteger(walletRestoredCents) || walletRestoredCents < 0)
    return 0
  return Math.max(0, approvedCents - walletRestoredCents)
}

export function supportReimbursedCents(issue: RefundIssue): number {
  if (issue.status !== 'refund_reimbursed')
    return 0
  const amount = issue.reimbursement?.amountCents
  return Number.isSafeInteger(amount) && Number(amount) > 0 ? Number(amount) : 0
}

// Only show a combined total when both recorded payments reconcile.
export function supportMixedReturnCents(issue: RefundIssue): number {
  const replacement = supportReimbursedCents(issue)
  const restored = issue.walletRestoredCents
  if (!replacement || !Number.isSafeInteger(restored) || restored <= 0)
    return 0
  const total = replacement + restored
  return Number.isSafeInteger(total) && total === issue.approvedCents ? total : 0
}

export function supportRefreshDelay(issues: RefundIssue[]): number | undefined {
  if (issues.some(issue => issue.status === 'refund_pending' || issue.status === 'refund_processing'))
    return pendingRefundRefreshMs
  // An operator can still resolve these after order tracking has ended.
  if (issues.some(issue => issue.status === 'needs_review'
    || issue.status === 'refund_review' || issue.status === 'refund_uncertain'
    || issue.status === 'refund_settlement_review'
    || (issue.refundConfirmed && issue.approvedCents > issue.walletRestoredCents)))
    return confirmedRefundRefreshMs
}
