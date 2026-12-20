import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { evaluateConfigurablePunchCard } from '../../app/Actions/Config/marketplace'
import { marketplaceConfigDefaults } from '../../config/marketplace'
import { GROUP_LIFETIME_MS, groupDeadline } from '../../app/Actions/Order/group'

/**
 * Stored times are UTC, however they are spelled.
 *
 * SQLite writes `YYYY-MM-DD HH:MM:SS` with no zone, and `Date.parse` or
 * `new Date()` read a zone-less date-time as the HOST's local time. On a UTC
 * server that is invisible; on any other host every such time moves by the
 * offset. These run with the process in Los Angeles to prove the app's reads
 * go through `parseSqlDateTime`, which reads them as the UTC they are.
 */
const originalTz = process.env.TZ

beforeAll(() => {
  process.env.TZ = 'America/Los_Angeles'
})

afterAll(() => {
  process.env.TZ = originalTz
})

describe('stored times on a host outside UTC', () => {
  test('the runner really is in Los Angeles, so a local-time read would show', () => {
    expect(new Date('2026-07-01 12:00:00').toISOString()).toBe('2026-07-01T19:00:00.000Z')
  })

  test('a group\'s deadline counts from its UTC creation time', () => {
    expect(groupDeadline('2026-07-01 12:00:00', null)).toBe(Date.UTC(2026, 6, 1, 12) + GROUP_LIFETIME_MS)
    expect(groupDeadline('2026-07-01T12:00:00.000', null)).toBe(Date.UTC(2026, 6, 1, 12) + GROUP_LIFETIME_MS)
  })

  test('a punch card expires on its UTC last-stamp time', () => {
    const config = { ...marketplaceConfigDefaults, loyalty: { ...marketplaceConfigDefaults.loyalty, stampExpiryDays: 1 } }
    const card = { currentStamps: 3, targetStamps: 10, rewardCents: 500, lastStampAt: '2026-07-01 12:00:00' }

    // 23 hours after the stamp in UTC: still live. Read as Los Angeles time
    // the stamp would be 7 hours later, and this would still pass; 25 hours
    // after is where a local read goes wrong.
    expect(evaluateConfigurablePunchCard(card, 1000, config, new Date(Date.UTC(2026, 6, 2, 11))).expired).toBe(false)
    expect(evaluateConfigurablePunchCard(card, 1000, config, new Date(Date.UTC(2026, 6, 2, 13))).expired).toBe(true)
  })
})
