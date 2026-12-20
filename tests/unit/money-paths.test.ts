import type { OrderConnectPayment, ReadConnectFunds } from '../../app/Actions/Payment/order-connect'
import type { ReadTransferReversal } from '../../app/Actions/Payment/connect-support-refund'
import type { WalletReversal, WalletTransfer } from '../../app/Actions/Payment/wallet-transfer-provider'
import { describe, expect, test } from 'bun:test'
import { db } from '@stacksjs/database/runtime'
import { ledgerSettlement } from '../../app/Actions/Money/settlement'
import { supportRefundLedgerEntries, supportRefundLedgerMatches } from '../../app/Actions/Order/support-refund-ledger'
import { verifyFailedDestinationRefundSettlement, verifySupportConnectSettlement } from '../../app/Actions/Payment/connect-support-refund'
import { orderConnectPayment } from '../../app/Actions/Payment/order-connect'
import { unconfirmedOrderPayment } from '../../app/Actions/Payment/order-payment-state'
import { inspectWalletReversals, readWalletSupportSettlement } from '../../app/Actions/Payment/wallet-support-refund'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

function seedOrder(fields: Record<string, unknown> = {}) {
  const [marketId] = database.seed('markets', [factory.market({ slug: `market-${crypto.randomUUID().slice(0, 8)}`, currency: 'usd' })])
  const [businessId] = database.seed('businesses', [factory.business({ slug: `kitchen-${crypto.randomUUID().slice(0, 8)}`, market_id: marketId, is_partner: 1 })])
  const [customerId] = database.seed('customers', [{ name: 'Buyer', email: `${crypto.randomUUID()}@example.invalid`, avatar: '' }])
  const [orderId] = database.seed('orders', [{
    uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED', order_type: 'PICKUP',
    total_amount: 2000, currency: 'USD', requires_checkout_payment: 1, checkout_wallet_cents: 0,
    tracking_token: crypto.randomUUID(), ...fields,
  }])
  return { orderId: orderId!, businessId: businessId!, customerId: customerId! }
}

function pay(orderId: number, fields: Record<string, unknown> = {}) {
  database.seed('payments', [{
    uuid: crypto.randomUUID(), order_id: orderId, payment_provider: 'stripe', method: 'creditCard', status: 'succeeded',
    transaction_id: `pi_${crypto.randomUUID().replaceAll('-', '')}`, amount: 2000, currency: 'USD', ...fields,
  }])
}

async function unconfirmed(orderId: number): Promise<boolean> {
  const [row] = await db.unsafe(`SELECT (${unconfirmedOrderPayment}) AS unconfirmed FROM orders WHERE orders.id = ?`, [orderId])
    .execute() as Array<{ unconfirmed: number }>
  return Number(row?.unconfirmed) === 1
}

async function settlementOf(ledgerId: number): Promise<string> {
  const [row] = await db.unsafe(`SELECT ${ledgerSettlement} AS settlement FROM ledger_entries AS ledger WHERE ledger.id = ?`, [ledgerId])
    .execute() as Array<{ settlement: string }>
  return String(row?.settlement)
}

function ledger(orderId: number, partyType: 'business' | 'courier', partyId: number, kind = 'delivery_fee') {
  return database.seed('ledger_entries', [{
    uuid: crypto.randomUUID(), order_id: orderId, party_type: partyType, party_id: partyId, kind, currency: 'usd', amount_cents: 300,
  }])[0]!
}

describe('an order payment the kitchen may act on', () => {
  test('a card order is confirmed only by a succeeded Stripe intent in its own currency', async () => {
    const { orderId } = seedOrder()
    expect(await unconfirmed(orderId)).toBe(true)

    pay(orderId, { status: 'processing' })
    expect(await unconfirmed(orderId)).toBe(true)

    const other = seedOrder()
    pay(other.orderId, { currency: 'EUR' })
    expect(await unconfirmed(other.orderId)).toBe(true)

    const charge = seedOrder()
    pay(charge.orderId, { transaction_id: 'ch_notAnIntent' })
    expect(await unconfirmed(charge.orderId)).toBe(true)

    const paid = seedOrder()
    pay(paid.orderId)
    expect(await unconfirmed(paid.orderId)).toBe(false)

    const unpaidCheckout = seedOrder({ requires_checkout_payment: 0 })
    expect(await unconfirmed(unpaidCheckout.orderId)).toBe(false)
  })

  test('a wallet-tender order is confirmed only once every credit it used is captured and not released', async () => {
    const { orderId, customerId } = seedOrder({ total_amount: 500, checkout_wallet_cents: 500 })
    const [creditId] = database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: customerId, currency: 'usd', amount_cents: 500 }])
    expect(await unconfirmed(orderId)).toBe(true)

    const [allocation] = database.seed('order_wallet_allocations', [{ order_id: orderId, store_credit_id: creditId, amount_cents: 500 }])
    expect(await unconfirmed(orderId)).toBe(true)

    await db.updateTable('order_wallet_allocations').set({ captured_at: 1_790_000_000 }).where('id', '=', allocation!).execute()
    expect(await unconfirmed(orderId)).toBe(false)

    await db.updateTable('order_wallet_allocations').set({ released_at: 1_790_000_100 }).where('id', '=', allocation!).execute()
    expect(await unconfirmed(orderId)).toBe(true)
  })
})

describe('when a ledger row is money that can be paid out', () => {
  function delivered(orderId: number, courierId: number, stop: 'completed' | 'failed' = 'completed') {
    const [route] = database.seed('delivery_routes', [{
      uuid: crypto.randomUUID(), courier_id: courierId, courier: 'Courier', vehicle: 'Bike', stops: 1,
      delivery_time: 10, total_distance: 1, last_active: new Date().toISOString(), status: 'completed',
    }])
    database.seed('delivery_stops', [{ uuid: crypto.randomUUID(), order_id: orderId, delivery_route_id: route, address: 'Example', type: 'dropoff', status: stop }])
  }

  test('a merchant row is pending until the payment is confirmed, then available', async () => {
    const { orderId, businessId } = seedOrder()
    const row = ledger(orderId, 'business', businessId, 'order_revenue')
    expect(await settlementOf(row)).toBe('pending')
    pay(orderId)
    expect(await settlementOf(row)).toBe('available')
  })

  test('a Connect order stays pending until the merchant transfer is recorded', async () => {
    const { orderId, businessId } = seedOrder()
    pay(orderId)
    const [account] = database.seed('business_connect_accounts', [{ uuid: crypto.randomUUID(), business_id: businessId, country: 'US', stripe_account_id: `acct_${crypto.randomUUID().slice(0, 8)}` }])
    const [plan] = database.seed('order_connect_payments', [{
      order_id: orderId, business_connect_account_id: account, stripe_account_id: 'acct_settlement', currency: 'usd',
      total_cents: 2000, merchant_cents: 1700, platform_cents: 200, courier_cents: 0, tax_cents: 100, uuid: crypto.randomUUID(),
    }])
    const row = ledger(orderId, 'business', businessId, 'order_revenue')
    expect(await settlementOf(row)).toBe('pending')
    await db.updateTable('order_connect_payments').set({ stripe_transfer_id: 'tr_settled' }).where('id', '=', plan!).execute()
    expect(await settlementOf(row)).toBe('available')
  })

  test('a courier earns a paid delivery once the dropoff is complete, and never on a failed or cancelled one', async () => {
    const [courierId] = database.seed('couriers', [factory.courier()])
    const done = seedOrder({ order_type: 'DELIVERY' })
    pay(done.orderId)
    const earned = ledger(done.orderId, 'courier', courierId!)
    expect(await settlementOf(earned)).toBe('pending')
    delivered(done.orderId, courierId!)
    expect(await settlementOf(earned)).toBe('available')

    const failed = seedOrder({ order_type: 'DELIVERY' })
    pay(failed.orderId)
    delivered(failed.orderId, courierId!, 'failed')
    expect(await settlementOf(ledger(failed.orderId, 'courier', courierId!))).toBe('unearned')

    const cancelled = seedOrder({ order_type: 'DELIVERY', status: 'CANCELLED' })
    expect(await settlementOf(ledger(cancelled.orderId, 'courier', courierId!))).toBe('unearned')
  })

  test('a dine-in order is pending until its table bill is paid, and unearned once cancelled', async () => {
    const open = seedOrder({ order_type: 'DINE_IN', requires_checkout_payment: 0 })
    expect(await settlementOf(ledger(open.orderId, 'business', open.businessId, 'order_revenue'))).toBe('pending')
    const cancelled = seedOrder({ order_type: 'DINE_IN', requires_checkout_payment: 0, status: 'CANCELLED' })
    expect(await settlementOf(ledger(cancelled.orderId, 'business', cancelled.businessId, 'order_revenue'))).toBe('unearned')
    const billed = seedOrder({ order_type: 'DINE_IN', requires_checkout_payment: 0 })
    pay(billed.orderId)
    expect(await settlementOf(ledger(billed.orderId, 'business', billed.businessId, 'order_revenue'))).toBe('available')
  })
})

describe('the ledger rows a support refund writes', () => {
  const issue = { uuid: 'issue-ledger', order_id: 0, approved_cents: 1200, tax_refund_cents: 200, fault_party: 'merchant' }

  test('the party at fault funds the refund net of tax, and restored wallet credit is credited back', () => {
    expect(supportRefundLedgerEntries(issue, { business_id: 9, currency: 'EUR' }, 300)).toEqual([
      expect.objectContaining({ party_type: 'business', party_id: 9, kind: 'refund', amount_cents: -1000, currency: 'eur', external_reference: 'support-refund:issue-ledger:business' }),
      expect.objectContaining({ party_type: 'tax', party_id: 0, amount_cents: -200, external_reference: 'support-refund:issue-ledger:tax' }),
      expect.objectContaining({ party_type: 'platform', party_id: 0, amount_cents: 300, description: 'Wallet credit restored', external_reference: 'support-refund:issue-ledger:wallet' }),
    ])
    const platform = supportRefundLedgerEntries({ ...issue, fault_party: 'platform', tax_refund_cents: 0 }, { business_id: 9, currency: 'usd' }, 0)
    expect(platform).toEqual([expect.objectContaining({ party_type: 'platform', party_id: 0, amount_cents: -1200, description: 'Order support card refund' })])
  })

  test('matches only when exactly those rows were recorded', async () => {
    const { orderId, businessId } = seedOrder()
    const refund = { ...issue, uuid: crypto.randomUUID(), order_id: orderId }
    const order = { business_id: businessId, currency: 'usd' }
    expect(await supportRefundLedgerMatches(refund, order, 300)).toBe(false)

    const rows = supportRefundLedgerEntries(refund, order, 300).map(entry => ({ ...entry, uuid: crypto.randomUUID() }))
    await db.insertInto('ledger_entries').values(rows.slice(0, 2)).execute()
    expect(await supportRefundLedgerMatches(refund, order, 300)).toBe(false)
    await db.insertInto('ledger_entries').values(rows.slice(2)).execute()
    expect(await supportRefundLedgerMatches(refund, order, 300)).toBe(true)
    // Asked about a different wallet amount, the same rows no longer match.
    expect(await supportRefundLedgerMatches(refund, order, 200)).toBe(false)

    for (const [approved, tax, wallet] of [[0, 0, 0], [1000, 1200, 0], [1000, 0, 1000], [1000, -1, 0], [1000.5, 0, 0]])
      expect(await supportRefundLedgerMatches({ ...refund, approved_cents: approved!, tax_refund_cents: tax! }, order, wallet!)).toBe(false)
  })
})

describe('the Connect side of a destination-charge refund', () => {
  const destination = 'acct_SupportConnect'
  const plan = {
    id: 1, order_id: 1, uuid: 'plan-support', business_connect_account_id: 1, stripe_account_id: destination, currency: 'usd',
    total_cents: 2000, cash_cents: 2000, wallet_credit_cents: 0, merchant_cents: 1700, platform_cents: 200, courier_cents: 0, tax_cents: 100,
    stripe_charge_id: 'ch_Support', stripe_transfer_id: 'tr_Support', stripe_fee_id: 'fee_Support', settlement_merchant: null,
  } as unknown as OrderConnectPayment
  const intent = { id: 'pi_Support', latest_charge: 'ch_Support' }

  function funds(state: { refunded: number, reversed: number, feeRefunded: number }): ReadConnectFunds {
    return async () => ({
      charge: {
        id: 'ch_Support', livemode: false, payment_intent: 'pi_Support', currency: 'usd', amount: 2000, amount_captured: 2000,
        amount_refunded: state.refunded, paid: true, captured: true, transfer_data: { destination, amount: null },
        transfer: 'tr_Support', application_fee: 'fee_Support', application_fee_amount: 300,
      },
      transfer: { id: 'tr_Support', livemode: false, destination, source_transaction: 'ch_Support', currency: 'usd', amount: 2000,
        reversed: state.reversed === 2000, amount_reversed: state.reversed },
      fee: { id: 'fee_Support', livemode: false, account: destination, currency: 'usd', amount: 300, amount_refunded: state.feeRefunded,
        refunded: state.feeRefunded === 300, originating_transaction: 'ch_Support', charge: 'ch_Support' },
    })
  }
  const reversals = (fields: Record<string, unknown> = {}): ReadTransferReversal => async (transfer, id) => ({
    id, amount: 1000, currency: 'usd', transfer, source_refund: 're_Support', ...fields,
  })
  const refund = (fields: Record<string, unknown> = {}) => ({
    id: 're_Support', payment_intent: 'pi_Support', charge: 'ch_Support', amount: 1000, currency: 'usd', status: 'succeeded' as const,
    metadata: {}, transfer_reversal: 'trr_Support', ...fields,
  })

  test('a partial refund is matched once the charge, the proportional fee refund and the linked reversal agree', async () => {
    const current = refund()
    const provider = (feeRefunded = 150, refunded = 1000) => ({ funds: funds({ refunded, reversed: 1000, feeRefunded }), reversal: reversals() })
    expect(await verifySupportConnectSettlement(plan, intent, [current], { refundCents: 0, merchantCents: 0 }, current, provider()))
      .toEqual({ status: 'matched', merchantCents: 850, reversalId: 'trr_Support' })

    // Stripe has not refunded the charge yet, or rounded the fee refund below its share.
    expect(await verifySupportConnectSettlement(plan, intent, [current], { refundCents: 0, merchantCents: 0 }, current, provider(150, 0)))
      .toEqual({ status: 'waiting' })
    expect(await verifySupportConnectSettlement(plan, intent, [current], { refundCents: 0, merchantCents: 0 }, current, provider(149)))
      .toEqual({ status: 'waiting' })
    // More fee back than this refund's share, or a booked history that does not add up, needs a person.
    expect(await verifySupportConnectSettlement(plan, intent, [current], { refundCents: 0, merchantCents: 0 }, current, provider(151)))
      .toEqual({ status: 'review' })
    expect(await verifySupportConnectSettlement(plan, intent, [current], { refundCents: 500, merchantCents: 400 }, current, provider()))
      .toEqual({ status: 'review' })
  })

  test('a refund whose transfer reversal is missing or belongs to another refund is not matched', async () => {
    const provider = { funds: funds({ refunded: 1000, reversed: 1000, feeRefunded: 150 }), reversal: reversals() }
    const unlinked = refund({ transfer_reversal: null })
    expect(await verifySupportConnectSettlement(plan, intent, [unlinked], { refundCents: 0, merchantCents: 0 }, unlinked, provider))
      .toEqual({ status: 'waiting' })
    const foreign = { ...provider, reversal: reversals({ source_refund: 're_Other' }) }
    expect(await verifySupportConnectSettlement(plan, intent, [refund()], { refundCents: 0, merchantCents: 0 }, refund(), foreign))
      .toEqual({ status: 'review' })
  })

  test('a failed refund is verified only once Stripe has put the reversed transfer back', async () => {
    const failed = refund({ status: 'failed' })
    const provider = (reversed: number) => ({ funds: funds({ refunded: 0, reversed, feeRefunded: 150 }), reversal: reversals() })
    expect(await verifyFailedDestinationRefundSettlement(plan, failed, provider(1000))).toEqual({
      state: 'verified', transferReversal: { cents: 1000, currency: 'usd' }, chargeFeeRefunded: { cents: 150, currency: 'usd' },
    })
    expect(await verifyFailedDestinationRefundSettlement(plan, failed, provider(999))).toEqual({ state: 'pending' })
    expect(await verifyFailedDestinationRefundSettlement(plan, refund({ status: 'failed', transfer_reversal: null }), provider(1000))).toEqual({ state: 'pending' })
    expect(await verifyFailedDestinationRefundSettlement(plan, refund(), provider(1000))).toEqual({ state: 'mismatch' })
    expect(await verifyFailedDestinationRefundSettlement(plan, refund({ status: 'failed', charge: 'ch_Other' }), provider(1000))).toEqual({ state: 'mismatch' })
    expect(await verifyFailedDestinationRefundSettlement({ ...plan, stripe_transfer_id: null } as OrderConnectPayment, failed, provider(1000))).toEqual({ state: 'pending' })
  })
})

describe('the merchant transfer behind a wallet-tender support refund', () => {
  const account = 'acct_WalletSupport'

  async function walletPlan() {
    const { orderId, businessId, customerId } = seedOrder({ checkout_wallet_cents: 500 })
    const [connect] = database.seed('business_connect_accounts', [{ uuid: crypto.randomUUID(), business_id: businessId, country: 'US', stripe_account_id: `${account}${orderId}` }])
    database.seed('order_connect_payments', [{
      order_id: orderId, business_connect_account_id: connect, stripe_account_id: account, currency: 'usd', uuid: crypto.randomUUID(),
      total_cents: 2000, cash_cents: 1500, wallet_credit_cents: 500, merchant_cents: 1700, platform_cents: 200, courier_cents: 0, tax_cents: 100,
      stripe_transfer_id: `tr_Wallet${orderId}`, transfer_funding_currency: 'usd', transfer_funding_cents: 1700, transfer_started_at: 1_790_000_000,
      transfer_state: 'settled',
    }])
    const plan = (await orderConnectPayment(orderId))!
    const [issueId] = database.seed('order_issues', [{ uuid: crypto.randomUUID(), order_id: orderId, customer_id: customerId, category: 'missing_item', approved_cents: 500 }])
    const issue = { id: issueId!, uuid: database.connection().query<{ uuid: string }, [number]>('SELECT uuid FROM order_issues WHERE id = ?').get(issueId!)!.uuid, order_id: orderId }
    const transfer: WalletTransfer = {
      id: plan.stripe_transfer_id!, livemode: false, amount: 1700, amount_reversed: 0, currency: 'usd', destination: account,
      destination_payment: 'py_Wallet', metadata: { tipamiConnectOrder: plan.uuid! }, reversed: false, source_transaction: null,
      source_type: 'card', transfer_group: `tipami.wallet.${plan.uuid}`,
    }
    return { plan, issue, transfer, orderId }
  }

  function supportReversal(transfer: WalletTransfer, issueUuid: string, fields: Partial<WalletReversal> = {}): WalletReversal {
    return {
      id: 'trr_WalletSupport', amount: 500, currency: 'usd', transfer: transfer.id, source_refund: null,
      destination_payment_refund: 'pyr_WalletSupport', metadata: { tipamiOrderIssue: issueUuid },
      balance_transaction: { source: transfer.id, currency: 'usd', amount: 500, net: 500 }, ...fields,
    }
  }

  function provider(transfer: WalletTransfer, reversals: WalletReversal[], hasMore = false) {
    return {
      list: async (group: string) => ({ data: group === transfer.transfer_group ? [transfer] : [], has_more: false }),
      reversals: async () => ({ data: reversals, has_more: hasMore }),
      recipientPayment: async (_account: string, id: string) => ({
        id, livemode: false, paid: true, amount: 1700, currency: 'usd', source_transfer: transfer.id,
        balance_transaction: { source: id, currency: 'usd', net: 1700 },
      }),
      recipientRefund: async (_account: string, id: string) => ({
        id, amount: 500, currency: 'usd', charge: 'py_Wallet', status: 'succeeded' as const,
        balance_transaction: { source: id, currency: 'usd', net: -500 },
      }),
    }
  }

  test('reads a clean transfer, a cancellation reversal, and refuses reversals nobody asked for', async () => {
    const { plan, transfer } = await walletPlan()
    expect(await inspectWalletReversals(plan, transfer, provider(transfer, []))).toEqual({ state: 'matched', supportSourceCents: 0, supportMerchantCents: 0, current: undefined, cancellation: undefined })

    const closing = supportReversal(transfer, '', { id: 'trr_Close', amount: 1700, metadata: { tipamiCancellationId: 'cancel-1' } })
    const reversedTransfer = { ...transfer, amount_reversed: 1700, reversed: true }
    expect(await inspectWalletReversals(plan, reversedTransfer, provider(reversedTransfer, [closing]), { cancellation: 'cancel-1' }))
      .toMatchObject({ state: 'matched', cancellation: { id: 'trr_Close' } })
    expect(await inspectWalletReversals(plan, reversedTransfer, provider(reversedTransfer, [closing]), { cancellation: 'cancel-2' })).toEqual({ state: 'review' })
    expect(await inspectWalletReversals(plan, transfer, provider(transfer, [], true))).toEqual({ state: 'review' })
    // Stripe shows money reversed that no listed reversal accounts for yet.
    expect(await inspectWalletReversals(plan, reversedTransfer, provider(reversedTransfer, []))).toEqual({ state: 'pending' })
  })

  test('verifies a recorded support reversal against its attempt, its refund and the merchant ledger', async () => {
    const { plan, issue, transfer, orderId } = await walletPlan()
    const load = (reversals: WalletReversal[]) => async () => provider({ ...transfer, amount_reversed: reversals.reduce((sum, row) => sum + row.amount, 0) }, reversals)
    const tender = { walletCents: 0, refundId: 're_WalletSupport' }
    expect(await readWalletSupportSettlement(plan, issue, tender, load([]))).toBeUndefined()

    database.seed('order_wallet_transfer_reversals', [{
      order_connect_payment_id: plan.id, order_issue_id: issue.id, source_cents: 500, merchant_cents: 500, wallet_cents: 0,
      stripe_refund_id: 're_WalletSupport', started_at: 1_790_000_100,
    }])
    expect(await readWalletSupportSettlement(plan, issue, { ...tender, walletCents: 100 }, load([]))).toEqual({ state: 'mismatch' })
    expect(await readWalletSupportSettlement(plan, issue, tender, async () => null)).toEqual({ state: 'unavailable' })
    // The reversal has not appeared on the transfer yet.
    expect(await readWalletSupportSettlement(plan, issue, tender, load([]))).toEqual({ state: 'pending' })

    const reversal = supportReversal(transfer, issue.uuid)
    // Proven at Stripe, but the merchant's ledger does not show it yet.
    expect(await readWalletSupportSettlement(plan, issue, tender, load([reversal]))).toEqual({ state: 'mismatch' })

    database.seed('ledger_entries', [{
      uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: 1, kind: 'payout', currency: 'usd', amount_cents: 500,
      external_reference: `support-connect-refund:${issue.uuid}:${reversal.id}`,
    }])
    expect(await readWalletSupportSettlement(plan, issue, tender, load([reversal]))).toEqual({
      state: 'verified', transferReversal: { cents: 500, currency: 'usd' }, merchantDebit: { cents: 500, currency: 'usd' },
    })
    expect(await inspectWalletReversals(plan, { ...transfer, amount_reversed: 500 }, provider(transfer, [reversal]), { issueId: issue.id }))
      .toMatchObject({ state: 'matched', supportSourceCents: 500, supportMerchantCents: 500, current: { id: reversal.id } })
  })
})
