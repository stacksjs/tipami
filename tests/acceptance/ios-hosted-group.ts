import type { SimulatorStep } from '@stacksjs/mobile/testing'
import { slug } from './android-checkout'
import { guestTotal } from './group-order-fixture'
import { createHostedGroup } from './hosted-group'

export async function hostedGroup(origin: string, slot: string, note: string, fillGuest: SimulatorStep[]) {
  const { code, guest, productId, verify, refunded } = await createHostedGroup(origin, slot, note)
  const pay: SimulatorStep[] = [
    { command: 'scrollto', text: 'native-share-pay' },
    { command: 'tapid', text: 'native-share-pay' },
    { command: 'systemexpect', text: 'tipami.org', seconds: 25 },
    { command: 'systemtap', text: 'Continue' },
    { command: 'expect', text: 'Stripe test mode', seconds: 40 },
    { command: 'expect', text: 'Card number', seconds: 40 },
  ]
  const steps: SimulatorStep[] = [
    { command: 'launch' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
    { command: 'openurl', url: `tipami://places/${slug}?group=${code}` },
    { command: 'expectexact', text: 'Join the group order', seconds: 40 },
    { command: 'typeid', id: 'native-group-name', text: guest },
    { command: 'return' },
    { command: 'tapid', text: 'native-group-submit' },
    { command: 'scrollto', text: 'Adding as ' + guest },
    { command: 'scrollto', text: 'native-menu-item-action-' + productId },
    { command: 'tapid', text: 'native-menu-item-action-' + productId },
    { command: 'tapid', text: 'native-dish-add-cta' },
    { command: 'exec', name: 'lock-group' },
    { command: 'expectid', text: 'native-share-total', seconds: 35 },
    { command: 'labelid', id: 'native-share-total', text: guestTotal },
    ...pay,
    { command: 'tree', name: 'group-payment-tree' },
    { command: 'tapid', text: 'Close' },
    { command: 'expectid', text: 'native-share-cancel', seconds: 35 },
    { command: 'scrollto', text: 'native-share-cancel' },
    { command: 'tapid', text: 'native-share-cancel' },
    { command: 'exec', name: 'verify-canceled-share' },
    { command: 'terminate' },
    { command: 'launch' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
    { command: 'openurl', url: 'tipami://places/' + slug },
    { command: 'expectid', text: 'native-share-total', seconds: 35 },
    { command: 'labelid', id: 'native-share-total', text: guestTotal },
    ...pay,
    ...fillGuest,
    { command: 'expectid', text: 'native-share-receipt', seconds: 75 },
    { command: 'exec', name: 'verify-guest-receipt' },
    { command: 'exec', name: 'pay-web-host' },
    { command: 'exec', name: 'place-group' },
    { command: 'absentid', text: 'native-share-track' },
  ]
  return { steps, verify, refunded }
}
