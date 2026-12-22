import { expect, test } from 'bun:test'
import { openStatus } from '../../app/Actions/Business/hours'
import { loadHours } from '../../app/Actions/Business/business-hours'
import { merchantHourDay, merchantHourRows, updateHours } from '../../app/Actions/Merchant/hours'
import { refreshDatabase } from '../support/database'
import { seedMarketAndBusiness } from '../support/fixtures'

const database = refreshDatabase()

test('a day that is closed keeps its hours for when it opens again', async () => {
  const { businessId } = seedMarketAndBusiness(database, 'home-cook', { is_partner: 1 })
  const row = (day_of_week: number, opens_at: number, closes_at: number, is_closed = 0) => ({ uuid: crypto.randomUUID(), business_id: businessId, day_of_week, opens_at, closes_at, is_closed })
  database.seed('business_hours', [row(1, 660, 840), row(1, 1020, 1260), row(2, 540, 600), row(3, 0, 0, 1)])
  const day = async (index: number) => merchantHourDay(index, await merchantHourRows(businessId))
  const save = async (index: number, intervals: Array<{ opensAt: number, closesAt: number }>) =>
    await updateHours('home-cook', { dayOfWeek: index, isClosed: intervals.length === 0, intervals, revision: (await day(index)).revision }) as { day: Awaited<ReturnType<typeof day>> }

  const own = [{ opensAt: 660, closesAt: 840 }, { opensAt: 1020, closesAt: 1260 }]
  const closed = (await save(1, [])).day
  expect(closed).toMatchObject({ isClosed: true, intervals: [], lastIntervals: own })
  // Monday noon in Los Angeles: a closed day is closed, whatever it remembers.
  const intervals = (await loadHours([businessId])).get(businessId)!.filter(entry => entry.dayOfWeek === 1)
  expect(openStatus(intervals, 'America/Los_Angeles', new Date('2026-03-02T20:00:00Z')).state).toBe('closed')

  expect((await save(1, closed.lastIntervals)).day).toMatchObject({ isClosed: false, intervals: own, lastIntervals: [] })
  // A day that never had hours has none to come back to.
  expect((await day(3)).lastIntervals).toEqual([])
  expect((await day(2)).intervals).toEqual([{ opensAt: 540, closesAt: 600 }])
})
