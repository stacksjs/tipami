import { linkedCustomerIds, sharedBuyerDetails } from '../../Queries/Order/buyer-identity'

/**
 * Every customer row that is the same buyer as the given ones.
 *
 * A customer row is cheap: a fresh `x-visitor` token makes one, and so does a
 * new account. Counting support claims or referrals per row lets one person
 * look like many, so a buyer is read across what is hard to replace:
 *
 * - the account: every customer row of a user that owns one of these rows;
 * - the card or bank account: every row that paid with an instrument these
 *   rows paid with (`payments.payment_fingerprint`, the provider's fingerprint);
 * - the delivery address: every row that had an order delivered to an address
 *   these rows had an order delivered to.
 *
 * One hop, not a closure: a shared card or address joins two buyers, but a
 * chain of them does not grow into a neighbourhood.
 */
export async function linkedBuyerCustomers(customerIds: readonly number[]): Promise<number[]> {
  const seed = [...new Set(customerIds.filter(id => Number.isSafeInteger(id) && id > 0))]
  if (!seed.length)
    return []
  const rows = await linkedCustomerIds(seed)
  return rows.map(row => Number(row.id))
}

/** Whether two sets of customer rows share a paying card or bank account, or a delivery address. */
export async function buyersShareInstrumentOrAddress(left: readonly number[], right: readonly number[]): Promise<boolean> {
  if (!left.length || !right.length)
    return false
  const [row] = await sharedBuyerDetails(left, right)
  return Number(row?.shared ?? 0) === 1
}
