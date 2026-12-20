import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { acceptanceCopy, acceptanceLocales } from '../acceptance/android-checkout'
import { prepareIosLocalization } from '../acceptance/ios-localization'

test('localized pickups confirm each submission, including the Dutch retry, and leave backgrounded review unsent', async () => {
  const slot = new Date(Date.now() + 3 * 86400000).toISOString()
  const days = [{ date: slot.slice(0, 10), slots: [slot] }]
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json({ data: { days, timeZone: 'Europe/Amsterdam' } }),
  })
  const database = new Database(':memory:')
  try {
    const { steps } = await prepareIosLocalization(database, server.url.origin)
    const reviews = steps.flatMap((step, index) => {
      if (step.command !== 'labelid' || step.id !== 'native-place-confirm')
        return []
      const next = steps[index + 1]
      return [[step.text, next?.command === 'tapid' ? next.text : next?.command]]
    })
    const [english, german, dutch] = acceptanceLocales.map(locale => acceptanceCopy(locale).t('checkout.confirm_order'))
    expect(reviews).toEqual([
      [english, 'background'],
      [english, 'native-place-confirm'],
      [german, 'native-place-confirm'],
      [dutch, 'native-place-confirm'],
      [dutch, 'native-place-confirm'],
    ])
  }
  finally {
    database.close()
    server.stop(true)
  }
})
