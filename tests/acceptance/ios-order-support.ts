import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { OrderIssueRecord } from '../../app/Actions/Order/issues'
import { strict as assert } from 'node:assert'
import { nativeMoney } from '../../resources/functions/native-api'
import { paidPickup, pickupDish, pickupExtra, pickupExtraLabel, pickupNote } from './support/paid-pickup'
import { restaurant, slug } from './support/demo-kitchen'
import { acceptanceCopy } from './support/locales'
import { openIosDestination } from './support/ios-navigation'
import { signInOnIos } from './support/sign-in'

const email = 'customer@tipami.test'
const retry = 'native-track-support-retry'
const report = 'native-track-report'
const submit = 'native-track-issue-submit'
const copy = acceptanceCopy('en')
const unavailable = copy.t('order_support.load_failed')

export async function prepareIosOrderSupport(databasePath: string, origin: string) {
  const { buyer, orderId, trackingToken, subtotal, choice } = await paidPickup(databasePath, origin, 'order-support')
  assert(choice)
  const more = `native-option-more-${choice.optionId}`
  const less = `native-option-less-${choice.optionId}`
  const path = `/api/orders/${trackingToken}/issues`
  const reorder = `native-orders-reorder-${orderId}`
  const reorderPath = `/api/orders/${orderId}/reorder`
  const ready = await buyer.send(path)
  assert(ready.ok && ready.body?.canReport === true && ready.body.data.length === 0, 'The completed pickup can accept its first support report')
  const [line] = ready.body.reportableItems as { id: number, name: string, quantity: number }[]
  assert(line?.name === pickupDish && line.quantity === 2)
  const addItem = `native-track-issue-more-${line.id}`
  const steps: SimulatorStep[] = [
    ...openIosDestination('Account', true),
    { command: 'expectid', text: 'native-account-scroll', seconds: 40 },
    ...signInOnIos(email),
    { command: 'openurl', url: `tipami://track?code=${trackingToken}` },
    { command: 'expectid', text: 'native-track-scroll', seconds: 45 },
    { command: 'expectexact', text: 'Picked up', seconds: 40 },
    { command: 'scrollto', text: pickupExtraLabel },
    { command: 'expectexact', text: pickupExtraLabel, seconds: 15 },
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
    ...openIosDestination(copy.t('nav.orders'), false),
    { command: 'expectid', text: 'native-orders-scroll', seconds: 30 },
    { command: 'scrollto', text: reorder },
    { command: 'labelid', id: reorder, text: [copy.t('orders_screen.reorder'), restaurant, copy.t('earnings.order_ref', { id: orderId })].join(' · ') },
    { command: 'tapid', text: reorder },
    { command: 'expectid', text: 'native-checkout-scroll', seconds: 30 },
    { command: 'scrollto', text: 'native-quote-order' },
    { command: 'tapid', text: 'native-quote-order' },
    { command: 'expectexact', text: copy.t('native.checkout.review_title'), seconds: 35 },
    { command: 'scrollto', text: 'native-checkout-summary' },
    { command: 'tapid', text: 'native-checkout-summary' },
    { command: 'expectexact', text: pickupDish, seconds: 15 },
    { command: 'expectexact', text: '2×', seconds: 15 },
    { command: 'expectexact', text: pickupExtraLabel, seconds: 15 },
    { command: 'expectexact', text: pickupNote, seconds: 15 },
    { command: 'shot', name: 'reordered-pickup-review' },
    { command: 'openurl', url: `tipami://places/${slug}?dish=${encodeURIComponent(pickupDish)}` },
    { command: 'expectid', text: 'native-place-scroll', seconds: 30 },
    { command: 'scrollto', text: 'native-menu-item-action-' + choice.productId },
    { command: 'tapid', text: 'native-menu-item-action-' + choice.productId },
    { command: 'scrollto', text: more },
    { command: 'labelid', id: more, text: copy.t('cart.add_one_named', { name: pickupExtra }) },
    { command: 'tapid', text: more },
    { command: 'expectexact', text: nativeMoney(choice.single, '€'), seconds: 15 },
    { command: 'tapid', text: more },
    { command: 'expectexact', text: nativeMoney(choice.double, '€'), seconds: 15 },
    { command: 'shot', name: 'repeatable-extra-limit' },
    { command: 'labelid', id: less, text: copy.t('cart.remove_one_named', { name: pickupExtra }) },
    { command: 'tapid', text: less },
    { command: 'expectexact', text: nativeMoney(choice.single, '€'), seconds: 15 },
  ]

  let placements = 0
  const reorders: number[] = []
  const reads: number[] = []
  const writes: number[] = []
  let saved: OrderIssueRecord | undefined
  let recovered: OrderIssueRecord[] = []
  return {
    steps,
    observedRoutes: [
      [`POST ${reorderPath}`, 'pickup-reorder'],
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
      if (pathname === '/api/orders' && method === 'POST')
        placements++
      if (pathname === reorderPath && method === 'POST') {
        reorders.push(response.status)
        const { data } = await response.clone().json()
        assert.equal(data.fulfilment, 'pickup')
        assert.equal(data.estimatedSubtotalCents, subtotal)
        assert.equal(data.lines.length, 1)
        const [item] = data.lines
        assert.equal(item.name, pickupDish)
        assert.deepEqual(item.modifierIds, [choice.optionId, choice.optionId])
        assert.deepEqual(item.modifierNames, [pickupExtra, pickupExtra])
        assert.equal(item.quantity, 2)
        assert.equal(item.notes, pickupNote)
        assert.equal(item.unitPriceCents * item.quantity, subtotal)
      }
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
      assert.deepEqual(reorders, [200])
      assert.equal(placements, 0, 'Review must not place a second order')
      assert.deepEqual(reads, [503, 200, 503, 200], 'Both support outages were followed by a successful Retry')
      assert.deepEqual(writes, [201], 'The installed screen submitted exactly one report')
      assert(saved && saved.orderId === orderId && saved.category === 'missing_item')
      assert.equal(recovered.length, 1)
      assert.equal(recovered[0].id, saved.id, 'The authorized API returned the same report after retry')
      const persisted = await buyer.send(path)
      assert(persisted.ok && persisted.body.data.length === 1 && persisted.body.data[0].id === saved.id)
      return { reorders, placements, supportReads: reads, reportResponses: writes, reportStatus: saved.status, reportPersisted: true }
    },
  }
}
