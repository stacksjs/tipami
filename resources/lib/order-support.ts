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
  if (Number.isSafeInteger(amount) && Number(amount) > 0)
    return Number(amount)
  const { approvedCents, walletRestoredCents } = issue
  if (!Number.isSafeInteger(approvedCents) || !Number.isSafeInteger(walletRestoredCents) || walletRestoredCents < 0)
    return 0
  return Math.max(0, approvedCents - walletRestoredCents)
}

export function supportRefreshDelay(issues: RefundIssue[]): number | undefined {
  if (issues.some(issue => issue.status === 'refund_pending' || issue.status === 'refund_processing'))
    return pendingRefundRefreshMs
  if (issues.some(issue => issue.status === 'refund_settlement_review'
    || (issue.refundConfirmed && issue.approvedCents > issue.walletRestoredCents)))
    return confirmedRefundRefreshMs
}
