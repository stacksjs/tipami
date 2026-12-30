import { db } from '@stacksjs/database/runtime'
import { describe, expect, test } from 'bun:test'
import { recentActivity } from '../../app/Actions/Social/activity'
import { createPlaceCheckin, placeCheckinsFor, removePlaceCheckin } from '../../app/Actions/Social/checkins'
import { answerQuestion, askQuestion, withdraw } from '../../app/Actions/Social/community'
import { socialNotificationsFor } from '../../app/Actions/Social/notifications'
import { ensureProfile } from '../../app/Actions/Social/profile'
import { assertDatabaseCount, refreshDatabase } from '../support/database'
import { seedMarketAndBusiness, seedUser } from '../support/fixtures'

/** Where somebody ate, who may read it, and taking it back. */

const database = refreshDatabase({ auth: true })

async function world() {
  seedMarketAndBusiness(database, 'ramen', { is_partner: 1 })
  const maya = await seedUser('maya@demo.tipami.invalid', 'Maya')
  const noor = await seedUser('noor@demo.tipami.invalid', 'Noor')
  await ensureProfile(maya)
  await ensureProfile(noor)
  return { maya, noor }
}

const closeProfile = (userId: number) => db.updateTable('profiles').set({ is_public: 0 } as never).where('user_id', '=', userId).execute()

describe('check-ins', () => {
  test('a second tap updates the same visit for that diner alone', async () => {
    const { maya, noor } = await world()
    const first = await createPlaceCheckin(maya, 'ramen', { note: 'Counter seat' })
    if (!first.ok)
      throw new Error(first.reason)
    await createPlaceCheckin(noor, 'ramen', { note: 'Window seat' })
    const edited = await createPlaceCheckin(maya, 'ramen', { note: "Chef's table" })

    expect(edited).toMatchObject({ ok: true, checkin: { id: first.checkin.id, note: "Chef's table" } })
    expect(await placeCheckinsFor('ramen', 10, noor)).toMatchObject([
      { mine: true, note: 'Window seat' },
      { mine: false, note: "Chef's table" },
    ])
  })

  test('of a closed profile are shown to nobody else, on the place or in the feed', async () => {
    const { maya, noor } = await world()
    await createPlaceCheckin(maya, 'ramen', { note: 'Counter seat' })
    expect(await placeCheckinsFor('ramen', 10, noor)).toMatchObject([{ note: 'Counter seat', mine: false }])

    await closeProfile(maya)
    expect(await placeCheckinsFor('ramen')).toEqual([])
    expect(await placeCheckinsFor('ramen', 10, noor)).toEqual([])
    expect((await recentActivity({ limit: 10 })).items.filter(item => item.kind === 'checkin')).toEqual([])
    expect(await placeCheckinsFor('ramen', 10, maya)).toMatchObject([{ note: 'Counter seat', mine: true }])
  })

  test('are taken back by the person who made them and nobody else', async () => {
    const { maya, noor } = await world()
    const made = await createPlaceCheckin(maya, 'ramen', {})
    const id = Number((made as { checkin: { id: number } }).checkin.id)
    expect(await removePlaceCheckin(noor, id)).toBe(false)
    assertDatabaseCount('place_checkins', 1)
    expect(await removePlaceCheckin(maya, id)).toBe(true)
    assertDatabaseCount('place_checkins', 0)
    expect(await removePlaceCheckin(maya, id)).toBe(false)
  })
})

test('an answer taken back leaves the asker\'s notifications too', async () => {
  const { maya, noor } = await world()
  const asked = await askQuestion(maya, 'ramen', 'Is the broth made with pork?') as { id: number }
  const answered = await answerQuestion(noor, asked.id, 'Yes, the tonkotsu is.') as { id: number }
  const answers = async () => (await socialNotificationsFor(maya)).items.filter(item => item.kind === 'answer')
  expect(await answers()).toHaveLength(1)
  expect(await withdraw(noor, 'answer', answered.id)).toEqual({ ok: true })
  expect(await answers()).toEqual([])
})
