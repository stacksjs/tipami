import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { OrderIssueRecord } from '../../app/Actions/Order/issues'
import { strict as assert } from 'node:assert'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { createNativeApi } from '../../resources/functions/native-api'
import { acceptanceCopy, buyerSchedule, dish, slug } from './android-checkout'
import { openIosDestination } from './ios-navigation'

const email = 'customer@tipami.test'
const retry = 'native-track-support-retry'
const report = 'native-track-report'
const submit = 'native-track-issue-submit'
const copy = acceptanceCopy('en')
const unavailable = copy.t('order_support.load_failed')

async function signIn(origin: string, email: string) {
  const storage = new Map([['tipami.visitor', crypto.randomUUID().replaceAll('-', '')]])
  const client = createNativeApi({
    secureStorage: {
      get: key => storage.get(key),
      set: (key, value) => { storage.set(key, value) },
    },
  }, origin)
  const login = await client.send('/login', 'POST', { email, password: DEMO_PASSWORD })
  assert(login.ok && typeof login.body?.access_token === 'string', 'The seeded account can sign in')
  await client.saveToken(login.body.access_token)
  return client
}

export async function prepareIosOrderSupport(origin: string) {
  const [buyer, merchant, schedule] = await Promise.all([
    signIn(origin, email),
    signIn(origin, 'laterne@tipami.test'),
    buyerSchedule(origin),
  ])
  const weekday = new Intl.DateTimeFormat('en', { timeZone: schedule.timeZone, weekday: 'short' }).format(new Date())
  const dayOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekday)
  const hours = await merchant.send(`/api/manage/${slug}/hours`, 'POST', { dayOfWeek, isClosed: false, opensAt: 0, closesAt: 1440 })
  assert(hours.ok, 'Open the disposable restaurant through merchant settings')

  const menu = await buyer.send(`/api/businesses/${slug}/menu`)
  assert(menu.ok)
  const item = menu.body?.data?.sections.flatMap((section: { items: { id: number, name: string }[] }) => section.items)
    .find((item: { name: string }) => item.name === dish) as { id: number } | undefined
  assert(item, 'The seeded restaurant has its fixture dish')
  const draft = {
    businessSlug: slug,
    fulfilment: 'pickup',
    lines: [{ productId: item.id, quantity: 2 }],
    placementKey: crypto.randomUUID(),
  }
  const quote = await buyer.send('/api/orders/quote', 'POST', draft)
  assert(quote.ok && Number.isSafeInteger(quote.body?.data?.totalCents), 'Quote the pickup through checkout')
  const placed = await buyer.send('/api/orders', 'POST', { ...draft, expectedTotalCents: quote.body.data.totalCents })
  assert.equal(placed.status, 201, 'Create a pickup for the seeded buyer')
  const { orderId, trackingToken } = placed.body.data
  assert(Number.isSafeInteger(orderId) && /^[a-f0-9]{24}$/.test(trackingToken))
  for (const status of ['PROCESSING', 'SHIPPED', 'DELIVERED']) {
    const result = await merchant.send(`/api/merchant/orders/${orderId}/status`, 'POST', { status })
    assert(result.ok && result.body?.data?.status === status, 'Complete the pickup through the merchant API')
  }

  const path = `/api/orders/${trackingToken}/issues`
  const ready = await buyer.send(path)
  assert(ready.ok && ready.body?.canReport === true && ready.body.data.length === 0, 'The completed pickup can accept its first support report')
  const [line] = ready.body.reportableItems as { id: number, name: string, quantity: number }[]
  assert(line?.name === dish && line.quantity === 2)
  const addItem = `native-track-issue-more-${line.id}`
  const steps: SimulatorStep[] = [
    ...openIosDestination('Account', true),
    { command: 'expectid', text: 'native-account-scroll', seconds: 40 },
    { command: 'scrollto', text: 'native-account-email' },
    { command: 'typeid', id: 'native-account-email', text: email },
    { command: 'typeid', id: 'native-account-password', text: DEMO_PASSWORD },
    { command: 'return' },
    { command: 'scrollto', text: 'Sign in' },
    { command: 'tapexact', text: 'Sign in' },
    { command: 'expectexact', text: 'Sign out', seconds: 45 },
    { command: 'openurl', url: `tipami://track?code=${trackingToken}` },
    { command: 'expectid', text: 'native-track-scroll', seconds: 45 },
    { command: 'expectexact', text: 'Picked up', seconds: 40 },
    { command: 'scrollto', text: retry },
    { command: 'expectexact', text: unavailable, seconds: 25 },
    { command: 'labelid', id: retry, text: copy.t('common.retry') },
    { command: 'absentid', text: report },
    { command: 'shot', name: 'order-support-unavailable' },
    { command: 'tapid', text: retry },
    { command: 'expectid', text: report, seconds: 30 },
    { command: 'absentid', text: retry },
    { command: 'scrollto', text: report },
    { command: 'tapid', text: report },
    { command: 'scrollto', text: addItem },
    { command: 'tapid', text: addItem },
    { command: 'scrollto', text: submit },
    { command: 'tapid', text: submit },
    { command: 'expect', text: 'Missing item · ', seconds: 35 },
    { command: 'scrollto', text: retry },
    { command: 'expectexact', text: unavailable, seconds: 25 },
    { command: 'expect', text: 'Missing item · ', seconds: 10 },
    { command: 'shot', name: 'order-support-report-retained' },
    { command: 'tapid', text: retry },
    { command: 'expectid', text: report, seconds: 30 },
    { command: 'absentid', text: retry },
    { command: 'expect', text: 'Missing item · ', seconds: 15 },
  ]

  const reads: number[] = []
  const writes: number[] = []
  let saved: OrderIssueRecord | undefined
  let recovered: OrderIssueRecord[] = []
  return {
    steps,
    observedRoutes: [
      [`GET ${path}`, 'support-read'],
      [`POST ${path}`, 'support-report'],
    ] as const,
    refuse(pathname: string, method: string) {
      if (pathname !== path || method !== 'GET' || (reads.length !== 0 && reads.length !== 2))
        return false
      reads.push(503)
      return true
    },
    async observe(pathname: string, method: string, response: Response) {
      if (pathname !== path)
        return
      if (method === 'GET') {
        reads.push(response.status)
        if (response.ok)
          recovered = (await response.clone().json()).data
      }
      else if (method === 'POST') {
        writes.push(response.status)
        if (response.ok)
          saved = (await response.clone().json()).data
      }
    },
    async verify() {
      assert.deepEqual(reads, [503, 200, 503, 200], 'Both support outages were followed by a successful Retry')
      assert.deepEqual(writes, [201], 'The installed screen submitted exactly one report')
      assert(saved && saved.orderId === orderId && saved.category === 'missing_item')
      assert.equal(recovered.length, 1)
      assert.equal(recovered[0].id, saved.id, 'The authorized API returned the same report after retry')
      const persisted = await buyer.send(path)
      assert(persisted.ok && persisted.body.data.length === 1 && persisted.body.data[0].id === saved.id)
      return { supportReads: reads, reportResponses: writes, reportStatus: saved.status, reportPersisted: true }
    },
  }
}
