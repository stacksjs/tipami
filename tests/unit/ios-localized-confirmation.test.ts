import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { acceptanceCopy, acceptanceLocales } from '../acceptance/support/locales'
import { prepareIosLocalization } from '../acceptance/ios-localization'
import { prepareIosOfflineCatalog } from '../acceptance/ios-offline-catalog'
import { dish } from '../acceptance/support/demo-kitchen'

function demoKitchen(request: Request, days: Array<{ date: string, slots: string[] }>): Response {
  return Response.json({ data: new URL(request.url).pathname.endsWith('/menu')
    ? { sections: [{ items: [{ id: 2, name: dish }] }] }
    : { days, timeZone: 'Europe/Amsterdam' } })
}

test('the iPhone journeys open the dish by its own button, never the first text containing "Add"', async () => {
  const slot = new Date(Date.now() + 3 * 86400000).toISOString()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => demoKitchen(request, [{ date: slot.slice(0, 10), slots: [slot] }]) })
  const database = new Database(':memory:')
  try {
    const labels = acceptanceLocales.map(locale => acceptanceCopy(locale).t('cart.add'))
    const localized = await prepareIosLocalization(database, server.url.origin)
    const offline = await prepareIosOfflineCatalog(server.url.origin, acceptanceLocales)
    for (const { steps } of [localized, offline]) {
      expect(steps.filter(step => step.command === 'scrollto' && labels.includes(step.text))).toEqual([])
      const scrolled = steps.findIndex(step => step.command === 'scrollto' && step.text === 'native-menu-item-action-2')
      expect(scrolled).toBeGreaterThan(-1)
      const [label, tap] = steps.slice(scrolled + 1, scrolled + 3)
      expect(label).toMatchObject({ command: 'labelid', id: 'native-menu-item-action-2' })
      expect(labels).toContain((label as { text: string }).text)
      expect(tap).toEqual({ command: 'tapid', text: 'native-menu-item-action-2' })
    }
  }
  finally {
    database.close()
    server.stop(true)
  }
})

test('localized pickups confirm each submission, including the Dutch retry, and leave backgrounded review unsent', async () => {
  const slot = new Date(Date.now() + 3 * 86400000).toISOString()
  const days = [{ date: slot.slice(0, 10), slots: [slot] }]
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: request => demoKitchen(request, days),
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

test('iOS distinguishes unsent Dutch checkout from receipt reads after confirmation and relaunch', async () => {
  const slot = new Date(Date.now() + 3 * 86400000).toISOString()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: request => demoKitchen(request, [{ date: slot.slice(0, 10), slots: [slot] }]),
  })
  const database = new Database(':memory:')
  try {
    const journey = await prepareIosLocalization(database, server.url.origin, ['nl'])
    const headers = new Headers({ 'accept-language': 'nl' })
    journey.interruptGuestSession()
    expect(journey.refuse('/api/csrf', 'GET')).toBe(true)
    const lookup = () => journey.observe('/api/checkout/attempts/key', 'GET', headers, Response.json({ data: { receipt: { orderId: 12 } } }))
    await expect(lookup()).rejects.toThrow('unsent order')
    await journey.observe('/api/orders', 'POST', headers, Response.json({ data: { orderId: 12, trackingToken: 'test', pricing: { totalCents: 900 }, scheduledFor: slot } }, { status: 201 }))
    await lookup()
    const commands = journey.steps.map(step => step.command)
    expect(commands).toContain('terminate')
    expect(commands.indexOf('launch')).toBeGreaterThan(commands.indexOf('terminate'))
  }
  finally {
    database.close()
    server.stop(true)
  }
})
