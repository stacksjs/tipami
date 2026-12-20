import type { ExpectedConnectTransfer } from '../../app/Actions/Payment/connect-transfer'
import type { WalletTransfer } from '../../app/Actions/Payment/wallet-transfer-provider'
import { describe, expect, test } from 'bun:test'
import { confirmConnectTransfer, connectTransferMatches, insufficientTransferBalance } from '../../app/Actions/Payment/connect-transfer'

const expected: ExpectedConnectTransfer = {
  group: 'tipami-courier-req',
  metadata: { key: 'tipamiCourierTransfer', value: 'req' },
  destination: { account: 'acct_Courier', currency: 'eur', cents: 920 },
  funding: { currency: 'usd', cents: 1000, fxQuote: 'fxq_1', fxExpiresAt: 2000 },
}

function transfer(fields: Partial<WalletTransfer> = {}): WalletTransfer {
  return {
    id: 'tr_Courier', livemode: false, amount: 1000, amount_reversed: 0, currency: 'usd', destination: 'acct_Courier',
    destination_payment: 'py_Courier', metadata: { tipamiCourierTransfer: 'req' }, reversed: false,
    source_transaction: null, source_type: 'card', transfer_group: 'tipami-courier-req', ...fields,
  }
}

const credited = (net = 920) => ({
  recipientPayment: async (_account: string, id: string) => ({
    id, livemode: false, amount: 1000, currency: 'usd', paid: true, source_transfer: 'tr_Courier',
    balance_transaction: { source: id, currency: 'eur', net, exchange_rate: 0.92 },
  }),
})

describe('confirming a Connect transfer', () => {
  test('one rule for merchant and courier transfers: every field must match what was requested', () => {
    expect(connectTransferMatches(transfer(), expected)).toBe(true)
    for (const fields of [
      { livemode: true }, { id: 'po_Courier' }, { transfer_group: 'tipami-courier-other' },
      { metadata: { tipamiConnectOrder: 'req' } }, { metadata: { tipamiCourierTransfer: 'other' } },
      { destination: 'acct_Other' }, { amount: 999 }, { currency: 'eur' }, { source_type: 'bank_account' as const },
      { source_transaction: 'ch_x' },
    ] as Array<Partial<WalletTransfer>>)
      expect(connectTransferMatches(transfer(fields), expected)).toBe(false)

    const merchant: ExpectedConnectTransfer = { ...expected, metadata: { key: 'tipamiConnectOrder', value: 'plan-uuid' } }
    expect(connectTransferMatches(transfer({ metadata: { tipamiConnectOrder: 'plan-uuid' } }), merchant)).toBe(true)
    expect(connectTransferMatches(transfer(), merchant)).toBe(false)
  })

  test('records only once the transfer is unreversed and credited exactly what the ledger will say', async () => {
    let recorded = 0
    const record = async () => {
      recorded++
      return 'settled' as const
    }
    expect(await confirmConnectTransfer(transfer({ reversed: true }), expected, credited(), record)).toBe('review')
    expect(await confirmConnectTransfer(transfer({ amount_reversed: 1 }), expected, credited(), record)).toBe('review')
    expect(await confirmConnectTransfer(transfer({ destination_payment: null }), expected, credited(), record)).toBe('awaiting_confirmation')
    expect(await confirmConnectTransfer(transfer(), expected, credited(919), record)).toBe('review')
    expect(recorded).toBe(0)
    expect(await confirmConnectTransfer(transfer(), expected, credited(), record)).toBe('settled')
    expect(recorded).toBe(1)
  })

  test('recognises a platform balance that is short right now', () => {
    expect(insufficientTransferBalance({ code: 'balance_insufficient' })).toBe(true)
    expect(insufficientTransferBalance(new Error('balance_insufficient'))).toBe(false)
    expect(insufficientTransferBalance(null)).toBe(false)
  })
})
