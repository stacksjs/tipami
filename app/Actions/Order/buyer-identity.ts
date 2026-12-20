import { db } from '@stacksjs/database/runtime'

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

  const marks = seed.map(() => '?').join(',')
  const rows = await db.unsafe(`
    WITH direct AS (
      SELECT id FROM customers WHERE id IN (${marks})
      UNION
      SELECT account.id FROM customers AS account
      JOIN customers AS given ON given.user_id = account.user_id
      WHERE given.id IN (${marks}) AND given.user_id IS NOT NULL
    ), linked AS (
      SELECT id FROM direct
      UNION
      SELECT other.customer_id FROM payments AS other
      WHERE other.customer_id IS NOT NULL AND other.payment_fingerprint IN (
        SELECT payment_fingerprint FROM payments
        WHERE customer_id IN (SELECT id FROM direct) AND payment_fingerprint IS NOT NULL
      )
      UNION
      SELECT other.customer_id FROM orders AS other
      WHERE other.customer_id IS NOT NULL AND ${addressKey('other')} IN (
        SELECT ${addressKey('orders')} FROM orders
        WHERE orders.customer_id IN (SELECT id FROM direct) AND ${addressKey('orders')} <> ''
      )
    )
    SELECT DISTINCT id FROM linked WHERE id IS NOT NULL
  `, [...seed, ...seed]).execute() as Array<{ id: number }>
  return rows.map(row => Number(row.id))
}

/** Whether two sets of customer rows share a paying card or bank account, or a delivery address. */
export async function buyersShareInstrumentOrAddress(left: readonly number[], right: readonly number[]): Promise<boolean> {
  if (!left.length || !right.length)
    return false
  const leftMarks = left.map(() => '?').join(',')
  const rightMarks = right.map(() => '?').join(',')
  const [row] = await db.unsafe(`
    SELECT EXISTS (
      SELECT 1 FROM payments AS mine JOIN payments AS theirs ON theirs.payment_fingerprint = mine.payment_fingerprint
      WHERE mine.customer_id IN (${leftMarks}) AND theirs.customer_id IN (${rightMarks}) AND mine.payment_fingerprint IS NOT NULL
    ) OR EXISTS (
      SELECT 1 FROM orders AS mine JOIN orders AS theirs ON ${addressKey('theirs')} = ${addressKey('mine')}
      WHERE mine.customer_id IN (${leftMarks}) AND theirs.customer_id IN (${rightMarks}) AND ${addressKey('mine')} <> ''
    ) AS shared
  `, [...left, ...right, ...left, ...right]).execute() as Array<{ shared: number }>
  return Number(row?.shared ?? 0) === 1
}

/** The delivery address as one comparable key. Indexed as `orders_delivery_address_key_index`. */
function addressKey(table: string): string {
  return `lower(trim(${table}.delivery_address))`
}
