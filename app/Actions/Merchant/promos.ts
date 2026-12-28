import type { PromoCodeRecord } from '@stacksjs/commerce/promo'
import { db, parseSqlDateTime } from '@stacksjs/database'
import { isCalendarDate, todayIn } from '@stacksjs/datetime'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { marketTimezone } from '../Business/business-hours'
import { t } from '../Locale/translate'
import { evaluateRestaurantPromo } from '../Order/promo'

/**
 * A restaurant's promo codes, managed by the people who run it.
 *
 * A code is the restaurant's own offer and comes out of its own revenue, so
 * the restaurant is who writes it: a percentage or an amount off the food, an
 * optional minimum order, an optional number of uses, and an optional number
 * of uses per buyer (a welcome code is usually one). Codes are switched
 * off, never deleted: an order that used one still points at it.
 */

export interface ManagedPromo {
  id: number
  code: string
  type: 'percentage' | 'fixed_amount'
  /** A percentage, or cents. */
  value: number
  minimumCents: number
  usageLimit: number | null
  /** How many orders one buyer may use it on, or null for no limit per buyer. */
  perCustomerLimit: number | null
  used: number
  active: boolean
  /** Listed under Promotions at checkout, rather than handed out by the restaurant. */
  showAtCheckout: boolean
}

/** A code a buyer can see and apply at checkout. */
export interface CheckoutPromo {
  id: number
  code: string
  type: 'percentage' | 'fixed_amount'
  value: number
  minimumCents: number
  /** The most a percentage takes off, in cents, when the restaurant capped it. */
  maxCents: number | null
  /** The last day it works, `YYYY-MM-DD`, when it ends. */
  endsOn: string | null
}

type Answer<T> = { ok: true, data: T } | { ok: false, status: 404 | 409 | 422, reason: string }

async function businessId(slug: string): Promise<number | null> {
  const business = await db.selectFrom('businesses').where('slug', '=', slug).where('deleted_at', 'is', null)
    .select(['id']).executeTakeFirst() as { id: number } | undefined
  return business ? Number(business.id) : null
}

function shape(row: Record<string, unknown>): ManagedPromo {
  return {
    id: Number(row.id),
    code: String(row.code),
    type: row.discount_type === 'percentage' ? 'percentage' : 'fixed_amount',
    value: Number(row.discount_value ?? 0),
    minimumCents: Number(row.min_order_amount ?? 0),
    usageLimit: row.usage_limit == null || Number(row.usage_limit) === 0 ? null : Number(row.usage_limit),
    perCustomerLimit: row.per_customer_limit == null || Number(row.per_customer_limit) === 0 ? null : Number(row.per_customer_limit),
    used: Number(row.usage_count ?? 0),
    active: Number(row.is_active) === 1 && row.status !== 'Expired',
    showAtCheckout: Number(row.show_at_checkout) === 1,
  }
}

function lastValidDate(value: PromoCodeRecord['end_date'], timeZone: string): string | null {
  if (isCalendarDate(value))
    return value
  const instant = parseSqlDateTime(value)
  return instant ? todayIn(timeZone, instant) : null
}

/**
 * The codes a restaurant chose to list at checkout, that work today.
 *
 * Only codes switched on for listing appear: the rest stay the restaurant's to
 * hand out. A code that has not started, has ended or is used up is left out,
 * because offering it would only end in a rejection.
 */
export async function checkoutPromos(slug: string, now = new Date()): Promise<CheckoutPromo[] | null> {
  const business = await db.selectFrom('businesses').leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug).where('businesses.deleted_at', 'is', null)
    .select(['businesses.id', 'markets.timezone']).executeTakeFirst()
  if (!business)
    return null

  const timeZone = marketTimezone(business.timezone)
  const rows = await db.selectFrom('coupons').where('business_id', '=', Number(business.id)).where('show_at_checkout', '=', 1)
    .where('is_active', '=', 1).orderBy('id', 'desc').selectAll().execute() as PromoCodeRecord[]
  return rows.filter(row => evaluateRestaurantPromo(row, null, now, timeZone).ok).slice(0, 12).map(row => ({
    id: Number(row.id),
    code: String(row.code),
    type: row.discount_type === 'percentage' ? 'percentage' : 'fixed_amount',
    value: Number(row.discount_value),
    minimumCents: Number(row.min_order_amount ?? 0),
    maxCents: row.max_discount_amount == null ? null : Number(row.max_discount_amount),
    endsOn: lastValidDate(row.end_date, timeZone),
  }))
}

export async function managedPromos(slug: string): Promise<ManagedPromo[] | null> {
  const id = await businessId(slug)
  if (id === null)
    return null

  const rows = await db.selectFrom('coupons').where('business_id', '=', id).orderBy('id', 'desc').selectAll()
    .execute() as Array<Record<string, unknown>>
  return rows.map(shape)
}

export async function addManagedPromo(slug: string, body: any): Promise<Answer<ManagedPromo>> {
  const id = await businessId(slug)
  if (id === null)
    return { ok: false, status: 404, reason: t('promos.missing_business') }

  const type = body?.type === 'fixed_amount' ? 'fixed_amount' : 'percentage'
  const syncCheck = await validateActionPayload(
    {
      code: String(body?.code ?? ''),
      value: Math.round(Number(body?.value)),
    },
    {
      code: 'promo-code',
      // A code may take the whole bill off, but not more than once over.
      value: type === 'percentage' ? 'minor-units:1,100' : 'minor-units:1,50000',
    },
  )
  if (!syncCheck.valid) {
    if (syncCheck.errors.code)
      return { ok: false, status: 422, reason: t('promos.code_too_short') }
    return { ok: false, status: 422, reason: t('promos.value_invalid') }
  }

  const code = String(syncCheck.validated.code)
  const value = Number(syncCheck.validated.value)

  const minimumCents = Math.max(0, Math.min(1_000_000, Math.round(Number(body?.minimumCents ?? 0)) || 0))
  const usageLimit = Math.max(0, Math.min(1_000_000, Math.round(Number(body?.usageLimit ?? 0)) || 0))
  const perCustomerLimit = Math.max(0, Math.min(1000, Math.round(Number(body?.perCustomerLimit ?? 0)) || 0))

  // Codes are unique across the marketplace, so two restaurants cannot both
  // print the same word on a flyer and have it mean two things.
  const uniqueCheck = await validateActionPayload({ code }, { code: 'unique:coupons,code' })
  if (!uniqueCheck.valid)
    return { ok: false, status: 409, reason: t('promos.code_taken') }

  const uuid = crypto.randomUUID()
  await db.insertInto('coupons').values({
    uuid,
    business_id: id,
    code,
    description: '',
    status: 'Active',
    is_active: 1,
    discount_type: type,
    discount_value: value,
    min_order_amount: minimumCents || null,
    usage_limit: usageLimit || null,
    per_customer_limit: perCustomerLimit || null,
    usage_count: 0,
    show_at_checkout: body?.showAtCheckout === true ? 1 : 0,
  } as never).executeTakeFirst()

  const row = await db.selectFrom('coupons').where('uuid', '=', uuid).selectAll().executeTakeFirst() as Record<string, unknown>
  return { ok: true, data: shape(row) }
}

/**
 * Switch a code on or off, or list it at checkout. It is never removed: past
 * orders name it.
 */
export async function updateManagedPromo(slug: string, promoId: number, body: any): Promise<Answer<ManagedPromo>> {
  const id = await businessId(slug)
  const row = id === null || !Number.isSafeInteger(promoId)
    ? undefined
    : await db.selectFrom('coupons').where('id', '=', promoId).where('business_id', '=', id).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
  if (!row)
    return { ok: false, status: 404, reason: t('promos.missing') }

  const changes: Record<string, unknown> = {}
  if (body && 'active' in body)
    Object.assign(changes, { is_active: body.active ? 1 : 0, status: 'Active' })
  if (body && 'showAtCheckout' in body)
    changes.show_at_checkout = body.showAtCheckout ? 1 : 0
  if (!Object.keys(changes).length)
    return { ok: false, status: 422, reason: t('promos.failed') }

  await db.updateTable('coupons').set(changes as never).where('id', '=', promoId).execute()
  return { ok: true, data: shape({ ...row, ...changes }) }
}
