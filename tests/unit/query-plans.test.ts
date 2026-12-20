import { describe, expect, test } from 'bun:test'
import { refreshDatabase } from '../support/database'

/**
 * The hot queries read through an index, not a scan.
 *
 * Each statement here is one the app runs on a poll, a sweep or a cascade, and
 * a missing index turns it into a read of the whole table every time. SQLite
 * says how it will run a statement in `EXPLAIN QUERY PLAN`: `SEARCH ... USING
 * INDEX` is what we want, `SCAN <table>` is the regression.
 */
const database = refreshDatabase()

function plan(sql: string): string {
  // Prepared and finalized here rather than through the connection's statement
  // cache, so no statement is left open for the truncate after each test.
  const statement = database.connection().prepare(`EXPLAIN QUERY PLAN ${sql}`)
  try {
    return (statement.all() as Array<{ detail: string }>).map(row => row.detail).join('\n')
  }
  finally {
    statement.finalize()
  }
}

function expectSearch(sql: string, table: string, index: string): void {
  const detail = plan(sql)

  expect(detail).toContain(index)
  expect(detail).not.toMatch(new RegExp(`SCAN ${table}\\b`))
}

describe('hot foreign keys are indexed', () => {
  test('a tab\'s rounds and a group\'s placed order are found by index', () => {
    expectSearch('SELECT id FROM orders WHERE tab_id = 1', 'orders', 'orders_tab_id_index')
    expectSearch('SELECT id FROM orders WHERE group_order_id = 1', 'orders', 'orders_group_order_id_index')
  })

  test('the housekeeping sweep checks for a placed group order by index', () => {
    const detail = plan(`
      SELECT id FROM group_orders
      WHERE status IN ('open', 'locked')
        AND NOT EXISTS (SELECT 1 FROM orders WHERE orders.group_order_id = group_orders.id)
      LIMIT 100
    `)

    expect(detail).toContain('orders_group_order_id_index')
    expect(detail).not.toMatch(/SCAN orders\b/)
  })

  test('an order\'s messages, adjustments and photos are read by index', () => {
    expectSearch('SELECT id FROM order_messages WHERE order_id = 1 ORDER BY id', 'order_messages', 'order_messages_order_id_index')
    expectSearch('SELECT id FROM order_adjustments WHERE order_id = 1', 'order_adjustments', 'order_adjustments_order_id_index')
    expectSearch('SELECT id FROM order_photos WHERE order_id = 1 AND kind = \'dropoff\'', 'order_photos', 'order_photos_order_id_index')
  })

  test('deleting an order does not scan its cascading children', () => {
    // A cascade runs `DELETE FROM child WHERE order_id = ?` for each child
    // table; that is the statement whose plan matters.
    expectSearch('DELETE FROM order_messages WHERE order_id = 1', 'order_messages', 'order_messages_order_id_index')
    expectSearch('DELETE FROM order_adjustments WHERE order_id = 1', 'order_adjustments', 'order_adjustments_order_id_index')
    expectSearch('DELETE FROM order_photos WHERE order_id = 1', 'order_photos', 'order_photos_order_id_index')
    expectSearch('DELETE FROM group_order_lines WHERE group_order_id = 1', 'group_order_lines', 'group_order_lines_group_order_id_index')
  })

  test('a table\'s open tab and a venue\'s floor are found by index', () => {
    expectSearch('SELECT id FROM tabs WHERE table_id = 1 AND status IN (\'open\', \'awaiting_payment\')', 'tabs', 'tabs_table_id_status_index')
    expectSearch('SELECT id FROM tabs WHERE business_id = 1 AND status = \'open\'', 'tabs', 'tabs_business_id_status_index')
    expectSearch('SELECT id, label FROM tables WHERE business_id = 1', 'tables', 'tables_business_id_index')
  })
})
