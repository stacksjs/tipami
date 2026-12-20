import type { SimulatorStep } from '@stacksjs/mobile/testing'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { openIosDestination } from './ios-navigation'
import { inviterEmail, paidPickup } from './ios-paid-pickup'

const email = 'customer@tipami.test'

export async function prepareIosReferral(databasePath: string, origin: string) {
  const { buyer: api, orderId, signIn } = await paidPickup(databasePath, origin, 'referral')
  const inviter = await signIn(inviterEmail)
  const invitation = await inviter.send('/api/referrals/code', 'POST', { currency: 'eur' })
  const referralCode = invitation.body?.data?.code as string | undefined
  assert(invitation.ok && referralCode && /^TIP-[0-9A-F]{10}$/.test(referralCode))
  const overview = await api.send('/api/referrals')
  assert.equal(overview.body?.data?.eligibleOrder?.id, orderId)

  const steps: SimulatorStep[] = [
    ...openIosDestination('Account', true),
    { command: 'expectid', text: 'native-account-scroll', seconds: 45 },
    { command: 'scrollto', text: 'native-account-email' },
    { command: 'typeid', id: 'native-account-email', text: email },
    { command: 'typeid', id: 'native-account-password', text: DEMO_PASSWORD },
    { command: 'return' },
    { command: 'scrollto', text: 'Sign in' },
    { command: 'tapexact', text: 'Sign in' },
    { command: 'expectexact', text: 'Sign out', seconds: 45 },
    ...openIosDestination('Orders', false),
    { command: 'scrollto', text: 'native-referrals-toggle' },
    { command: 'tapexact', text: 'Referral rewards' },
    { command: 'expectid', text: 'native-referrals-input', seconds: 35 },
    { command: 'scrollto', text: 'native-referrals-input' },
    { command: 'typeid', id: 'native-referrals-input', text: referralCode },
    { command: 'return' },
    { command: 'scrollto', text: 'native-referrals-apply' },
    { command: 'tapexact', text: 'Apply code' },
    { command: 'expectexact', text: 'Credit added to both wallets.', seconds: 35 },
    { command: 'shot', name: 'referral-redeemed' },
  ]

  let redeemed = false
  return {
    steps,
    observedRoutes: [['POST /api/referrals/redeem', 'referral-redeem']] as const,
    async observe(path: string, headers: Headers, response: Response) {
      if (path === '/api/referrals/redeem' && response.ok)
        redeemed = headers.has('authorization') && (await response.clone().json()).data.rewardCents === 1000
    },
    async verify() {
      assert(redeemed, 'The installed buyer must redeem the invitation')
      const duplicate = await api.send('/api/referrals/redeem', 'POST', { orderId, code: referralCode })
      assert.equal(duplicate.status, 409)

      using reader = new Database(databasePath, { readonly: true })
      const grants = reader.query<{ email: string, cents: number, currency: string }, [number]>(`
        SELECT users.email, credits.amount_cents AS cents, credits.currency FROM store_credits credits
        JOIN customers ON customers.id = credits.customer_id JOIN users ON users.id = customers.user_id
        WHERE credits.order_id = ?
      `).all(orderId)
      assert.deepEqual(grants.map(row => row.email).sort(), [email, inviterEmail].sort())
      assert(grants.every(row => row.cents === 1000 && row.currency === 'eur'))
      return { referralGrants: grants.length }
    },
  }
}
