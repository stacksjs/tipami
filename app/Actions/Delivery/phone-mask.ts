import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import { db } from '@stacksjs/database/runtime'

/**
 * Contact privacy masking and 4-digit dropoff confirmation PINs.
 *
 * Raw customer phone numbers should never be exposed directly on courier
 * screens when relay masking is enabled. Instead, Tipami renders a session
 * relay extension and masks personal digits, while high-value or disputed
 * orders can require a 4-digit handoff PIN before dropoff completes.
 */

function relaySecret(): string {
  if (process.env.APP_KEY)
    return process.env.APP_KEY
  if (process.env.NODE_ENV === 'production')
    throw new Error('APP_KEY is required in production for delivery relay and dropoff PIN HMACs.')
  return 'tipami-delivery-relay-dev-only'
}

export function maskPhoneNumber(rawPhone: string): string {
  const digits = String(rawPhone ?? '').replace(/\D/g, '')
  if (digits.length < 4)
    return ''
  return `***-***-${digits.slice(-4)}`
}

export function deliveryCallRelay(orderId: number, rawPhone: string): {
  maskedDisplay: string
  relayNumber: string
  extension: string
  hasContact: boolean
} {
  const digits = String(rawPhone ?? '').replace(/\D/g, '')
  if (digits.length < 4)
    return { maskedDisplay: '', relayNumber: '', extension: '', hasContact: false }

  const digest = createHmac('sha256', relaySecret()).update(`relay:${orderId}`).digest()
  const code = ((digest[0]! << 8) | digest[1]!) % 9000 + 1000
  const relayNumber = (process.env.TIPAMI_CALL_RELAY_NUMBER ?? '').replace(/[^+0-9]/g, '')

  return {
    maskedDisplay: maskPhoneNumber(rawPhone),
    relayNumber,
    extension: String(code),
    hasContact: true,
  }
}

export function generateDropoffPin(orderId: number): string {
  const digest = createHmac('sha256', relaySecret()).update(`pin:${orderId}`).digest()
  const pin = ((digest[2]! << 8) | digest[3]!) % 9000 + 1000
  return String(pin)
}

/**
 * Determine whether an order requires a 4-digit dropoff confirmation PIN
 * (high-value orders >= $75 / €75, or buyers with prior never-delivered claims).
 */
export async function requiresDropoffPin(orderTotalCents: number, customerIds: number[]): Promise<boolean> {
  if (orderTotalCents >= 7500)
    return true
  if (!customerIds.length)
    return false
  const prior = await db.selectFrom('order_issues')
    .where('customer_id', 'in', customerIds)
    .where('category', '=', 'never_delivered')
    .select(['id'])
    .limit(1)
    .execute() as unknown[]
  return prior.length > 0
}

export const MAX_PIN_ATTEMPTS = 5

/** Only called in a transaction recording a verified replacement or support decision. */
export async function rotateDropoffPin(orderId: number): Promise<void> {
  const order = await db.selectFrom('orders').where('id', '=', orderId).select('dropoff_pin_code').executeTakeFirst()
  if (!order?.dropoff_pin_code)
    return

  let replacement: string
  do {
    replacement = String(randomInt(1000, 10000))
  } while (replacement === order.dropoff_pin_code)
  await db.updateTable('orders')
    .set({ dropoff_pin_code: replacement, dropoff_pin_failures: 0 })
    .where('id', '=', orderId)
    .execute()
}

/** The caller holds the same write transaction through completion and settlement. */
export async function verifyDropoffPin(orderId: number, submittedPin: unknown): Promise<{ ok: boolean, reason?: string, locked?: boolean }> {
  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .select(['dropoff_pin_code', 'dropoff_pin_failures'])
    .executeTakeFirst()

  if (!order)
    return { ok: false, reason: 'No such order.' }

  const expected = String(order.dropoff_pin_code ?? '').trim()
  if (!expected)
    return { ok: true }

  const prior = Number(order.dropoff_pin_failures)
  if (prior >= MAX_PIN_ATTEMPTS)
    return { ok: false, locked: true, reason: 'Too many incorrect dropoff PIN attempts. Contact support to complete handoff.' }

  const given = typeof submittedPin === 'string' && /^\d{4}$/.test(submittedPin) ? submittedPin : ''
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    const [updated] = await db.unsafe(`
      UPDATE orders SET dropoff_pin_failures = dropoff_pin_failures + 1
      WHERE id = ? AND dropoff_pin_failures < ?
      RETURNING dropoff_pin_failures
    `, [orderId, MAX_PIN_ATTEMPTS]).execute() as Array<{ dropoff_pin_failures: number }>
    const locked = !updated || updated.dropoff_pin_failures >= MAX_PIN_ATTEMPTS
    return { ok: false, locked, reason: 'Dropoff PIN does not match the buyer confirmation code.' }
  }

  if (prior > 0)
    await db.updateTable('orders').set({ dropoff_pin_failures: 0 }).where('id', '=', orderId).execute()
  return { ok: true }
}
