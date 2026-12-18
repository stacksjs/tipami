import type { GuardResult } from '../../app/Actions/Admin/guards'

export interface GuardReport {
  allPassed: boolean
  results: (GuardResult & { title: string, detail: string })[]
}

// An empty or partial response cannot establish that the demo is safe.
export function checkedGuardReport(report: GuardReport): GuardReport {
  const required = new Set(['payments', 'reviews', 'orders', 'contact', 'noindex', 'robots'])
  if (!Array.isArray(report?.results) || report.results.some(check =>
    !check || !required.delete(check.key) || typeof check.ok !== 'boolean'
    || typeof check.title !== 'string' || !check.title.trim()
    || typeof check.detail !== 'string' || !check.detail.trim()
    || typeof check.detailKey !== 'string' || !check.detailKey.trim())
    || required.size || report.allPassed !== report.results.every(check => check.ok))
    throw new Error('Incomplete or inconsistent demo checks')
  return report
}
