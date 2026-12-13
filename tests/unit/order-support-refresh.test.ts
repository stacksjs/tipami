import { describe, expect, test } from 'bun:test'
import { supportRefreshDelay } from '../../resources/lib/order-support'

function report(status: string) {
  return { status, approvedCents: 0, walletRestoredCents: 0, refundConfirmed: false }
}

describe('receipt refresh while Marketplace resolves order reports', () => {
  test.each(['needs_review', 'refund_review', 'refund_uncertain', 'refund_settlement_review'])('keeps checking %s once a minute', (status) => {
    expect(supportRefreshDelay([report('rejected'), report(status)])).toBe(60_000)
  })

  test.each(['refund_pending', 'refund_processing'])('prioritizes %s over a second report awaiting an operator', (status) => {
    const issues = [report('needs_review'), report(status)]
    expect(supportRefreshDelay(issues)).toBe(15_000)
    expect(supportRefreshDelay(issues.reverse())).toBe(15_000)
  })

  test('stops when the last unresolved report is closed', () => {
    expect(supportRefreshDelay([])).toBeUndefined()
    const resolved = ['credit_issued', 'rejected', 'refund_reimbursed', 'refund_superseded'].map(report)
    expect(supportRefreshDelay([...resolved, report('needs_review')])).toBe(60_000)
    expect(supportRefreshDelay(resolved)).toBeUndefined()
  })

  test('checks for late card failures only when a confirmed refund includes a card portion', () => {
    const refund = { ...report('refunded'), approvedCents: 450, refundConfirmed: true }
    expect(supportRefreshDelay([refund])).toBe(60_000)
    expect(supportRefreshDelay([{ ...refund, walletRestoredCents: 125 }])).toBe(60_000)
    expect(supportRefreshDelay([{ ...refund, walletRestoredCents: 450 }])).toBeUndefined()
  })
})
