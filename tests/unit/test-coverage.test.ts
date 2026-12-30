import { describe, expect, test } from 'bun:test'
import { compare, formatBaseline, mergeCoverage, parseLcov, raise, ratchetedFile, readBaseline, summarize } from '../../scripts/test-coverage'

const base = '/repo'

function lcov(file: string, lines: Array<[number, number]>): string {
  return [`SF:${file}`, ...lines.map(([line, hits]) => `DA:${line},${hits}`), `LF:${lines.length}`, 'end_of_record', ''].join('\n')
}

describe('scripts/test-coverage.ts', () => {
  test('merges batches: a line any batch ran is covered', () => {
    const first = parseLcov(lcov('app/Actions/Payment/charge.ts', [[1, 1], [2, 0], [3, 0]]), base)
    const second = parseLcov(lcov('/repo/app/Actions/Payment/charge.ts', [[1, 0], [2, 4], [3, 0]]), base)
    const summary = summarize(mergeCoverage(first, second))
    expect(summary).toEqual({ 'app/Actions/Payment/charge.ts': { covered: 2, lines: 3 } })
  })

  test('ratchets only the money directories', () => {
    expect(ratchetedFile('app/Actions/Order/place.ts')).toBe(true)
    expect(ratchetedFile('app/Actions/Money/settlement.ts')).toBe(true)
    expect(ratchetedFile('app/Actions/Payment/stripe.ts')).toBe(true)
    expect(ratchetedFile('app/Actions/Csa/billing.ts')).toBe(true)
    expect(ratchetedFile('app/Actions/Dine/refunds.ts')).toBe(true)
    expect(ratchetedFile('app/Actions/Loyalty/wallet-credit.ts')).toBe(true)
    expect(ratchetedFile('app/Actions/Courier/transfer.ts')).toBe(true)
    expect(ratchetedFile('app/Queries/Payment/reversals.ts')).toBe(true)
    expect(ratchetedFile('app/Queries/Order/issue-refund.ts')).toBe(true)
    expect(ratchetedFile('app/Queries/Social/feed.ts')).toBe(false)
    expect(ratchetedFile('app/Actions/Orders.ts')).toBe(false)
    expect(ratchetedFile('app/Actions/Tiles/serve.ts')).toBe(false)
  })

  test('fails a file that lost coverage or lost its tests, and reports gains without failing', () => {
    const baseline = {
      'app/Actions/Order/a.ts': { covered: 8, lines: 10 },
      'app/Actions/Order/b.ts': { covered: 5, lines: 10 },
      'app/Actions/Order/c.ts': { covered: 5, lines: 10 },
      'app/Actions/Order/deleted.ts': { covered: 5, lines: 10 },
      'app/Actions/Order/same.ts': { covered: 1, lines: 2 },
    }
    const current = {
      'app/Actions/Order/a.ts': { covered: 7, lines: 10 },
      'app/Actions/Order/b.ts': { covered: 6, lines: 10 },
      'app/Actions/Order/new.ts': { covered: 0, lines: 4 },
      'app/Actions/Order/same.ts': { covered: 2, lines: 4 },
    }
    const result = compare(current, baseline, file => !file.endsWith('deleted.ts'))
    expect(result.failures).toEqual([
      'app/Actions/Order/a.ts: 70% of lines covered, recorded 80%',
      'app/Actions/Order/c.ts: no test loads it any more (recorded 50%)',
    ])
    expect(result.unrecorded).toEqual([
      'app/Actions/Order/b.ts: 60%, recorded 50%',
      'app/Actions/Order/new.ts: 0%, not recorded yet',
    ])
  })

  test('a partial run only raises the baseline', () => {
    const baseline = { 'app/Actions/Order/a.ts': { covered: 8, lines: 10 }, 'app/Actions/Order/b.ts': { covered: 5, lines: 10 } }
    const partial = { 'app/Actions/Order/a.ts': { covered: 2, lines: 10 }, 'app/Actions/Order/b.ts': { covered: 9, lines: 10 }, 'app/Actions/Money/c.ts': { covered: 1, lines: 1 } }
    expect(raise(baseline, partial)).toEqual({
      'app/Actions/Money/c.ts': { covered: 1, lines: 1 },
      'app/Actions/Order/a.ts': { covered: 8, lines: 10 },
      'app/Actions/Order/b.ts': { covered: 9, lines: 10 },
    })
  })

  test('the recorded baseline names its Bun and only ratcheted files, in the form --update writes', () => {
    const baseline = readBaseline()
    if (!baseline)
      throw new Error('tests/coverage-baseline.json is missing')
    expect(baseline.bun).toMatch(/^\d+\.\d+\.\d+/)
    const files = Object.keys(baseline.files)
    expect(files.length).toBeGreaterThan(0)
    expect(files.filter(file => !ratchetedFile(file))).toEqual([])
    for (const { covered, lines } of Object.values(baseline.files))
      expect(covered).toBeLessThanOrEqual(lines)
    expect(JSON.parse(formatBaseline(baseline))).toEqual(baseline)
  })
})
