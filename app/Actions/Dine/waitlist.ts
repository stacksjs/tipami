import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { notifyBuyerOrderMilestone } from '../Notify/dispatch'
import { t, translateFor } from '../Locale/translate'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'

/**
 * Live dine-in waitlist ("Join the line before you walk over").
 *
 * Replaces Yelp Waitlist with a zero-fee host stand queue connected directly
 * to each restaurant's dine-in floor, giving diners honest quoted wait times
 * and instant "Your table is ready" push/email alerts.
 */

export type WaitlistStatus = 'waiting' | 'notified' | 'seated' | 'cancelled' | 'no_show'

export interface WaitlistEntryView {
  id: number
  uuid: string
  businessSlug: string
  guestName: string
  partySize: number
  quotedWaitMinutes: number
  position: number
  status: WaitlistStatus
  notifiedAt: string | null
  seatedAt: string | null
  createdAt: string | null
}

function shapeEntry(row: Record<string, unknown>, businessSlug: string, position: number): WaitlistEntryView {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    businessSlug,
    guestName: String(row.guest_name ?? 'Guest'),
    partySize: Number(row.party_size ?? 2),
    quotedWaitMinutes: Number(row.quoted_wait_minutes ?? 15),
    position,
    status: String(row.status ?? 'waiting') as WaitlistStatus,
    notifiedAt: row.notified_at ? String(row.notified_at) : null,
    seatedAt: row.seated_at ? String(row.seated_at) : null,
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

export async function setWaitlistEnabled(
  businessSlug: string,
  enabled: boolean,
): Promise<{ ok: true, acceptsWaitlist: boolean } | { ok: false, status: 404, reason: string }> {
  const biz = await db.selectFrom('businesses').where('slug', '=', businessSlug).select(['id']).executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: t('refusals.business_not_found') }

  await db.updateTable('businesses')
    .set({ accepts_waitlist: enabled ? 1 : 0, updated_at: new Date().toISOString() } as never)
    .where('id', '=', Number(biz.id))
    .execute()

  return { ok: true, acceptsWaitlist: enabled }
}

export function waitEstimateMinutes(partiesAhead: number, partySize: number): number {
  return Math.max(5, Math.min(120, partiesAhead * 6 + (partySize >= 5 ? 4 : 0)))
}

export async function joinWaitlist(
  businessSlug: string,
  buyer: { visitorToken: unknown, userId: number | null },
  input: { guestName: string, partySize: number, contactPhone?: string },
): Promise<{ ok: true, entry: WaitlistEntryView } | { ok: false, status: 404 | 409 | 422, reason: string, code?: 'waitlist_already_here' | 'waitlist_too_many' }> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id', 'slug', 'name', 'accepts_waitlist', 'offers_dine_in'])
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return { ok: false, status: 404, reason: t('refusals.business_not_found') }
  if (Number(biz.accepts_waitlist ?? 0) !== 1)
    return { ok: false, status: 409, reason: t('refusals.waitlist_closed', { name: String(biz.name) }) }

  const checked = await validateActionPayload(
    {
      guestName: String(input.guestName ?? '').trim().slice(0, 80),
      partySize: Number(input.partySize ?? 2),
    },
    {
      guestName: 'trimmed-text:2,80',
      partySize: 'party-size',
    },
  )
  if (!checked.valid) {
    if (checked.errors.guestName)
      return { ok: false, status: 422, reason: t('refusals.waitlist_name') }
    return { ok: false, status: 422, reason: t('refusals.waitlist_size') }
  }
  const guestName = String(checked.validated.guestName)
  const partySize = Number(checked.validated.partySize)

  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, guestName)
  const contactPhone = String(input.contactPhone ?? '').trim().slice(0, 32)
  const uuid = crypto.randomUUID()

  const result = await db.transaction(async () => {
    // One place in the queue per party, and only a few queues at once: a
    // spot costs nothing to take, and every one pushes real guests back.
    const mine = customerId === null ? [] : [...new Set([customerId, ...await customerIdsForBuyer(buyer.visitorToken, buyer.userId)])]
    if (mine.length > 0) {
      const waiting = await db.selectFrom('waitlist_entries')
        .where('customer_id', 'in', mine)
        .where('status', 'in', ['waiting', 'notified'])
        .select(['business_id'])
        .execute() as unknown as Array<{ business_id: number }>
      if (waiting.some(entry => Number(entry.business_id) === Number(biz.id)))
        return { ok: false as const, status: 409 as const, reason: t('storefront_refresh.waitlist_already_here'), code: 'waitlist_already_here' as const }
      if (waiting.length >= MAX_ACTIVE_WAITLISTS)
        return { ok: false as const, status: 409 as const, reason: t('storefront_refresh.waitlist_too_many', { count: waiting.length }), code: 'waitlist_too_many' as const }
    }

    const active = await db.selectFrom('waitlist_entries')
      .where('business_id', '=', Number(biz.id))
      .where('status', 'in', ['waiting', 'notified'])
      .select(['id', 'party_size'])
      .execute() as unknown as Array<{ id: number, party_size: number }>

    const pos = active.length + 1
    // Honest heuristic: 6 minutes per party ahead + 4 minutes extra for large groups (5+)
    const quotedWaitMinutes = waitEstimateMinutes(active.length, partySize)

    await db.insertInto('waitlist_entries').values({
      uuid,
      business_id: Number(biz.id),
      customer_id: customerId,
      guest_name: guestName,
      party_size: partySize,
      contact_phone: contactPhone,
      quoted_wait_minutes: quotedWaitMinutes,
      status: 'waiting',
    } as never).executeTakeFirst()

    const inserted = await db.selectFrom('waitlist_entries')
      .where('uuid', '=', uuid)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown>

    return { ok: true as const, row: inserted, position: pos }
  }, sqliteWriteOptions())

  if (!result.ok)
    return result
  return { ok: true, entry: shapeEntry(result.row, String(biz.slug), result.position) }
}

/** How many live waitlists one party may stand in at once, across every place. */
export const MAX_ACTIVE_WAITLISTS = 2

async function findWaitlistBusiness(slug: string) {
  return db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .select(['id', 'slug', 'accepts_waitlist'])
    .executeTakeFirst()
}

export async function publicWaitlistStatus(businessSlug: string) {
  const biz = await findWaitlistBusiness(businessSlug)
  if (!biz)
    return null

  const partyCount = await db.selectFrom('waitlist_entries')
    .where('business_id', '=', Number(biz.id))
    .where('status', 'in', ['waiting', 'notified'])
    .count()

  return { acceptsWaitlist: Number(biz.accepts_waitlist ?? 0) === 1, partyCount }
}

export async function businessWaitlist(businessSlug: string): Promise<{
  ok: true
  acceptsWaitlist: boolean
  entries: WaitlistEntryView[]
} | { ok: false, status: 404, reason: string }> {
  const biz = await findWaitlistBusiness(businessSlug)
  if (!biz)
    return { ok: false, status: 404, reason: t('refusals.business_not_found') }

  const rows = await db.selectFrom('waitlist_entries')
    .where('business_id', '=', Number(biz.id))
    .where('status', 'in', ['waiting', 'notified'])
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as unknown as Array<Record<string, unknown>>

  return {
    ok: true,
    acceptsWaitlist: Number(biz.accepts_waitlist ?? 0) === 1,
    entries: rows.map((r, idx) => shapeEntry(r, String(biz.slug), idx + 1)),
  }
}

export async function advanceWaitlistEntry(
  businessSlug: string,
  entryUuid: string,
  nextStatus: 'notified' | 'seated' | 'cancelled' | 'no_show',
): Promise<{ ok: true, entry: WaitlistEntryView } | { ok: false, status: 404 | 409 | 422, reason: string }> {
  const checked = await validateActionPayload({ status: nextStatus }, { status: 'waitlist-status' })
  if (!checked.valid)
    return { ok: false, status: 422, reason: t('refusals.waitlist_status') }
  const normalizedStatus = String(checked.validated.status) as 'notified' | 'seated' | 'cancelled' | 'no_show'

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .select(['id', 'slug', 'name'])
    .executeTakeFirst() as { id: number, slug: string, name: string } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: t('refusals.business_not_found') }

  const existing = await db.selectFrom('waitlist_entries')
    .where('uuid', '=', entryUuid)
    .where('business_id', '=', Number(biz.id))
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!existing)
    return { ok: false, status: 404, reason: t('refusals.waitlist_missing') }

  const currentStatus = String(existing.status ?? 'waiting')
  if (currentStatus !== 'waiting' && (currentStatus !== 'notified' || normalizedStatus === 'notified'))
    return { ok: false, status: 409, reason: t('refusals.waitlist_done') }

  const nowIso = new Date().toISOString()
  const patch: Record<string, unknown> = { status: normalizedStatus, updated_at: nowIso }
  if (normalizedStatus === 'notified')
    patch.notified_at = nowIso
  if (normalizedStatus === 'seated')
    patch.seated_at = nowIso

  const changed = await db.updateTable('waitlist_entries')
    .set(patch as never)
    .where('id', '=', Number(existing.id))
    .where('status', '=', currentStatus)
    .returningAll()
    .executeTakeFirst()
  if (!changed)
    return { ok: false, status: 409, reason: t('refusals.waitlist_done') }

  if (normalizedStatus === 'notified' && existing.customer_id) {
    await notifyBuyerOrderMilestone({
      orderId: 0,
      customerId: Number(existing.customer_id),
      trackingToken: '',
      businessName: String(biz.name),
      stage: `waitlist_${entryUuid.slice(0, 8)}`,
      headline: locale => translateFor('dine_out.table_ready_title', locale, { name: String(biz.name) }),
      detail: locale => translateFor('dine_out.table_ready_body', locale, { size: Number(existing.party_size) }),
    })
  }

  return { ok: true, entry: shapeEntry(changed, String(biz.slug), 0) }
}

/** The party gave up its place. Answers the same whether it was theirs or not there at all. */
export async function leaveWaitlist(entryUuid: string, buyer: { visitorToken: unknown, userId: number | null }): Promise<boolean> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerIds.length)
    return false
  const left = await db.updateTable('waitlist_entries').set({ status: 'cancelled', updated_at: new Date().toISOString() } as never)
    .where('uuid', '=', entryUuid).where('customer_id', 'in', customerIds).where('status', 'in', ['waiting', 'notified'])
    .returning('id').executeTakeFirst()
  return Boolean(left)
}
