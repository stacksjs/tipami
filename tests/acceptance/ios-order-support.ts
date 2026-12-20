import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { OrderIssueRecord } from '../../app/Actions/Order/issues'
import { strict as assert } from 'node:assert'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { paidPickup } from './ios-paid-pickup'
import { acceptanceCopy, dish } from './android-checkout'
import { openIosDestination } from './ios-navigation'

const email = 'customer@tipami.test'
const retry = 'native-track-support-retry'
const report = 'native-track-report'
const submit = 'native-track-issue-submit'
const copy = acceptanceCopy('en')
const unavailable = copy.t('order_support.load_failed')

export async function prepareIosOrderSupport(databasePath: string, origin: string) {
  const { buyer, orderId, trackingToken } = await paidPickup(databasePath, origin, 'order-support')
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
    { command: 'expectexact', text: copy.t('order_support.refresh_failed'), seconds: 25 },
    { command: 'labelid', id: retry, text: copy.t('order_support.refresh_status') },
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
