import type { TransferFunding, WalletTransfer, WalletTransferProvider } from './wallet-transfer-provider'
import { isExpectedStripeMode } from './stripe-mode'
import { readConnectRecipient, walletTransferObjectId } from './wallet-transfer-provider'

/**
 * Proving that a Stripe Connect transfer Tipami sent is the one it meant to.
 *
 * Two things send money from the platform balance to a connected account with a
 * separate transfer: a merchant's share of a wallet-tender order, and a
 * courier's payout of earned delivery fees and tips. They are checked by one
 * rule, here, so the two cannot drift apart: the transfer must be in this
 * deployment's Stripe mode, in the expected transfer group, name the expected
 * request in its metadata, go to the expected account for exactly the funded
 * amount and currency from the card balance, and not be reversed; and the
 * payment it created on the connected account must have credited exactly what
 * the ledger is about to say was paid out. Only then is it recorded, and how it
 * is recorded is the caller's business.
 */
export type ConnectTransferState = 'awaiting_balance' | 'awaiting_confirmation' | 'review' | 'settled'

export interface ExpectedConnectTransfer {
  group: string
  /** The metadata key and value the transfer was created with. */
  metadata: { key: 'tipamiConnectOrder' | 'tipamiCourierTransfer', value: string }
  /** The connected account, and what it must be credited in its own currency. */
  destination: { account: string, currency: TransferFunding['currency'], cents: number }
  funding: TransferFunding
}

/** Whether a transfer is the one requested. A reversal is checked separately, since reversing one is how money goes back. */
export function connectTransferMatches(transfer: WalletTransfer, expected: ExpectedConnectTransfer): boolean {
  return isExpectedStripeMode(transfer) && /^tr_[a-z0-9]+$/i.test(transfer.id) && transfer.transfer_group === expected.group
    && transfer.metadata[expected.metadata.key] === expected.metadata.value
    && walletTransferObjectId(transfer.destination) === expected.destination.account
    && transfer.amount === expected.funding.cents && transfer.currency === expected.funding.currency
    && transfer.source_type === 'card' && transfer.source_transaction === null
}

/** Verify a transfer and what it credited, then let the caller record it. */
export async function confirmConnectTransfer(
  transfer: WalletTransfer,
  expected: ExpectedConnectTransfer,
  provider: Pick<WalletTransferProvider, 'recipientPayment'>,
  record: () => Promise<ConnectTransferState>,
): Promise<ConnectTransferState> {
  if (!connectTransferMatches(transfer, expected) || transfer.reversed || transfer.amount_reversed !== 0)
    return 'review'
  const credited = await readConnectRecipient(transfer, expected.destination, expected.funding, provider)
  if (credited.state !== 'matched')
    return credited.state
  return await record()
}

/** How long Stripe answers a repeated request with its first answer. A little under its own 24 hours. */
export const replaySeconds = 23 * 60 * 60

/** Long after any request still on its way would have reached Stripe. */
const quietSeconds = 15 * 60

/**
 * Whether an attempt Stripe holds no transfer for is certain never to become
 * one: nothing may send it any more (its quote ran out, or repeating it is no
 * longer safe) or Stripe refused it, and enough time has passed since.
 *
 * Only then can an operator start another attempt under a new idempotency key.
 * The caller has just listed the transfer group and found it empty.
 */
export function attemptIsDead(attempt: { startedAt: number, fxExpiresAt: number | null, refused: boolean }, now: number): boolean {
  const lastSend = attempt.refused ? attempt.startedAt : Math.min(attempt.startedAt + replaySeconds, attempt.fxExpiresAt ?? Number.POSITIVE_INFINITY)
  return now >= lastSend + quietSeconds
}

/** Stripe refused a transfer because the platform's balance is short right now; it can be sent once funds arrive. */
export function insufficientTransferBalance(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'balance_insufficient')
}
