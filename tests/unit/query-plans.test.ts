import { describe, expect, test } from 'bun:test'
import { buildMigrationPlan, generateDiffSql } from 'bun-query-builder'
import Business from '../../app/Models/Business'
import Customer from '../../app/Models/Customer'
import MembershipPass from '../../app/Models/MembershipPass'
import Table from '../../app/Models/Table'
import WaitlistEntry from '../../app/Models/WaitlistEntry'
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
  test('an order\'s courier offers, a courier\'s offers and a place\'s list picks are found by index', () => {
    expectSearch('SELECT id FROM delivery_offers WHERE order_id = 1', 'delivery_offers', 'delivery_offers_order_id_courier_id_index')
    expectSearch('SELECT id FROM delivery_offers WHERE courier_id = 1', 'delivery_offers', 'delivery_offers_courier_id_order_id_index')
    expectSearch('SELECT id FROM curated_list_items WHERE business_id = 1', 'curated_list_items', 'curated_list_items_business_id_index')
  })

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

/**
 * Timestamps are compared as instants, through `julianday()`, because the
 * columns hold more than one spelling of a time. The expression indexes in
 * `1797760411982-create-time-ordered-indexes.sql` let those comparisons search.
 */
describe('time-ordered polls and sweeps search by the instant', () => {
  const active = `'PENDING', 'PROCESSING', 'SHIPPED'`

  test('the SQLite model snapshot preserves all five time-ordered expression indexes and diffs cleanly', async () => {
    const { plan: snapshot } = await Bun.file(new URL('../../storage/framework/database/model-snapshot.sqlite.json', import.meta.url)).json()
    for (const [table, column, timeColumn, name] of [
      ['orders', 'business_id', 'created_at', 'orders_business_created_instant_index'],
      ['orders', 'status', 'created_at', 'orders_status_created_instant_index'],
      ['group_orders', 'status', 'created_at', 'group_orders_status_created_instant_index'],
      ['waitlist_entries', 'status', 'notified_at', 'waitlist_entries_status_notified_instant_index'],
      ['membership_passes', 'status', 'current_period_end', 'membership_passes_status_period_end_instant_index'],
    ] as const) {
      const model = snapshot.tables.find((entry: { table: string }) => entry.table === table)
      expect(model.indexes).toContainEqual({
        name,
        columns: [column, timeColumn],
        expressions: { [timeColumn]: 'julianday' },
        type: 'index',
      })
    }

    // The models they reference are planned too: a foreign key to a model that is not there is left out.
    const planned = buildMigrationPlan({ Business, Customer, Table, WaitlistEntry, MembershipPass }, { dialect: 'sqlite' })
    const built = { ...planned, tables: planned.tables.filter(({ table }) => table === 'waitlist_entries' || table === 'membership_passes') }
    const adopted = {
      dialect: 'sqlite' as const,
      tables: snapshot.tables.filter((entry: { table: string }) => entry.table === 'waitlist_entries' || entry.table === 'membership_passes'),
    }
    const sqlOnly = (statements: string[]) => statements.filter(line => !line.trimStart().startsWith('--'))
    expect(sqlOnly(generateDiffSql(adopted, built))).toEqual([])

    const withoutExpressions = {
      dialect: 'sqlite' as const,
      tables: built.tables.map(table => ({ ...table, indexes: table.indexes.filter(index => !index.expressions) })),
    }
    expect(sqlOnly(generateDiffSql(withoutExpressions, built))).toEqual([
      'CREATE INDEX IF NOT EXISTS "waitlist_entries_status_notified_instant_index" ON "waitlist_entries" ("status", julianday("notified_at"));',
      'CREATE INDEX IF NOT EXISTS "membership_passes_status_period_end_instant_index" ON "membership_passes" ("status", julianday("current_period_end"));',
    ])
  })

  test('the merchant board\'s recent history walks the index instead of sorting the merchant\'s orders', () => {
    const detail = plan(`
      SELECT id FROM orders WHERE business_id = 1 AND (status IS NULL OR status NOT IN (${active}))
      ORDER BY julianday(created_at) DESC, id DESC LIMIT 20
    `)

    expect(detail).toContain('orders_business_created_instant_index')
    expect(detail).not.toContain('TEMP B-TREE')
  })

  test('the merchant board\'s takings search a 26-hour range', () => {
    expect(plan(`
      SELECT id FROM orders WHERE business_id = 1
        AND julianday(created_at) >= julianday('2026-12-19T12:00:00Z') AND julianday(created_at) <= julianday('2026-12-20T14:00:00Z')
    `)).toContain('orders_business_created_instant_index (business_id=? AND <expr>>? AND <expr><?)')
  })

  test('the kitchen escalation searches pending orders by age', () => {
    const detail = plan(`
      SELECT id FROM orders
      WHERE status = 'PENDING' AND kitchen_acknowledged_at IS NULL AND kitchen_escalated_at IS NULL
        AND julianday(created_at) <= julianday('2026-12-20T14:00:00Z')
      ORDER BY id LIMIT 25
    `)

    expect(detail).toContain('orders_status_created_instant_index (status=? AND <expr><?)')
    expect(detail).not.toMatch(/SCAN orders\b/)
  })

  test('looking for orders to announce to a kitchen searches the pending ones', () => {
    const detail = plan(`
      SELECT id FROM orders
      WHERE status = 'PENDING' AND kitchen_notified_at IS NULL AND kitchen_acknowledged_at IS NULL
      ORDER BY id
    `)

    expect(detail).toContain('orders_status_created_instant_index (status=?')
    expect(detail).not.toMatch(/SCAN orders\b/)
  })

  test('the housekeeping sweep searches by status and age', () => {
    expect(plan(`
      SELECT id FROM waitlist_entries
      WHERE status = 'notified' AND notified_at IS NOT NULL AND julianday(notified_at) <= julianday('2026-12-20T14:00:00Z')
      LIMIT 100
    `)).toContain('waitlist_entries_status_notified_instant_index (status=? AND <expr><?)')

    expect(plan(`
      SELECT id FROM membership_passes
      WHERE status = 'active' AND current_period_end IS NOT NULL AND current_period_end != ''
        AND julianday(current_period_end) < julianday('2026-12-20T14:00:00Z')
      LIMIT 100
    `)).toContain('membership_passes_status_period_end_instant_index (status=? AND <expr><?)')

    const groups = plan(`
      SELECT id FROM group_orders
      WHERE status IN ('open', 'locked') AND julianday(created_at) < julianday('2026-12-19T14:00:00Z')
        AND NOT EXISTS (SELECT 1 FROM orders WHERE orders.group_order_id = group_orders.id)
      LIMIT 100
    `)
    expect(groups).toContain('group_orders_status_created_instant_index')
    expect(groups).not.toMatch(/SCAN group_orders\b/)
  })
})
