import { createHmac, timingSafeEqual } from 'node:crypto'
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

const MAX_PIN_ATTEMPTS = 5
const failedPinAttempts = new Map<number, { count: number, updatedAt: number }>()

function prunePinAttempts(now = Date.now()): void {
  if (failedPinAttempts.size <= 1000)
    return
  for (const [id, entry] of failedPinAttempts) {
    if (now - entry.updatedAt > 6 * 3600_000)
      failedPinAttempts.delete(id)
  }
}

export function resetDropoffPinAttemptsForTests(): void {
  failedPinAttempts.clear()
}

export async function verifyDropoffPin(orderId: number, submittedPin: unknown): Promise<{ ok: boolean, reason?: string, locked?: boolean }> {
  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .select(['dropoff_pin_code'])
    .executeTakeFirst() as { dropoff_pin_code?: string | null } | undefined

  if (!order)
    return { ok: false, reason: 'No such order.' }

  const expected = String(order.dropoff_pin_code ?? '').trim()
  if (!expected)
    return { ok: true }

  const prior = failedPinAttempts.get(orderId)
  if (prior && prior.count >= MAX_PIN_ATTEMPTS)
    return { ok: false, locked: true, reason: 'Too many incorrect dropoff PIN attempts. Contact support to complete handoff.' }

  const given = typeof submittedPin === 'string' && /^\d{4}$/.test(submittedPin) ? submittedPin : ''
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    const nextCount = (prior?.count ?? 0) + 1
    failedPinAttempts.set(orderId, { count: nextCount, updatedAt: Date.now() })
    prunePinAttempts()
    return { ok: false, locked: nextCount >= MAX_PIN_ATTEMPTS, reason: 'Dropoff PIN does not match the buyer confirmation code.' }
  }

  failedPinAttempts.delete(orderId)
  return { ok: true }
}
