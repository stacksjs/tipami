import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { dirname, resolve } from 'node:path'

export const fixturePin = '0428'

/** Only the runner's disposable demo database may be changed. */
export function requireHandoverPin(token: string) {
  const path = process.env.DB_DATABASE_PATH
  assert(process.env.APP_ENV === 'development' && path && process.env.RUNNER_TEMP)
  assert.equal(dirname(resolve(path)), resolve(process.env.RUNNER_TEMP))
  using database = new Database(path, { readwrite: true })
  const result = database.run(`
    UPDATE orders SET dropoff_pin_code = ?, dropoff_option = 'hand'
    WHERE tracking_token = ? AND order_type = 'DELIVERY' AND status = 'SHIPPED'
  `, [fixturePin, token])
  assert.equal(result.changes, 1)
}
