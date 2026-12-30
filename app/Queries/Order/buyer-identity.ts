import { executeSql, sql } from '@stacksjs/database/runtime'

/** Matches the indexed expression in orders_delivery_address_key_index. */
function addressKey(table: 'mine' | 'theirs' | 'other' | 'orders') {
  return sql`lower(trim(${sql.ref(table)}.delivery_address))`
}

export function linkedCustomerIds(seed: readonly number[]) {
  return executeSql<{ id: number }>(sql`
    WITH direct AS (
      SELECT id FROM customers WHERE id IN (${sql.list(seed)})
      UNION
      SELECT account.id FROM customers AS account
      JOIN customers AS given ON given.user_id = account.user_id
      WHERE given.id IN (${sql.list(seed)}) AND given.user_id IS NOT NULL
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
  `)
}

export function sharedBuyerDetails(left: readonly number[], right: readonly number[]) {
  return executeSql<{ shared: number }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM payments AS mine JOIN payments AS theirs ON theirs.payment_fingerprint = mine.payment_fingerprint
      WHERE mine.customer_id IN (${sql.list(left)}) AND theirs.customer_id IN (${sql.list(right)}) AND mine.payment_fingerprint IS NOT NULL
    ) OR EXISTS (
      SELECT 1 FROM orders AS mine JOIN orders AS theirs ON ${addressKey('theirs')} = ${addressKey('mine')}
      WHERE mine.customer_id IN (${sql.list(left)}) AND theirs.customer_id IN (${sql.list(right)}) AND ${addressKey('mine')} <> ''
    ) AS shared
  `)
}
