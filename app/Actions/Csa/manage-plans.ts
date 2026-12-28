import { randomUUID } from 'node:crypto'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { schema } from '@stacksjs/validation'
import type { Season } from './membership'
import { seasonFor } from './membership'

export interface CsaPlanInput {
  name?: string
  description?: string
  feeds?: string
  priceCents?: number
  cadence?: string
  dayOfWeek?: number
  offersDelivery?: boolean
  isActive?: boolean
}

export async function createCsaPlan(
  businessSlug: string,
  input: CsaPlanInput,
): Promise<{ ok: true, id: number, season: Season } | { ok: false, reason: string }> {
  const checked = await validateActionPayload(
    {
      name: String(input.name ?? '').trim().slice(0, 120),
      priceCents: Math.round(Number(input.priceCents ?? 0)),
      cadence: String(input.cadence ?? 'weekly'),
      dayOfWeek: Math.round(Number(input.dayOfWeek ?? 3)),
    },
    {
      name: 'trimmed-text:1,120',
      priceCents: 'minor-units:100,200000',
      cadence: 'csa-cadence',
      dayOfWeek: { rule: schema.number().integer().min(0).max(6).required() },
    },
  )
  if (!checked.valid) {
    if (checked.errors.name)
      return { ok: false, reason: 'Give the farm share box a name.' }
    if (checked.errors.priceCents)
      return { ok: false, reason: 'Box price must be between 1.00 and 2000.00.' }
    if (checked.errors.cadence)
      return { ok: false, reason: 'Cadence must be weekly, biweekly, or monthly.' }
    return { ok: false, reason: 'Pick a packing day between Sunday (0) and Saturday (6).' }
  }

  const name = String(checked.validated.name)
  const priceCents = Number(checked.validated.priceCents)
  const cadence = String(checked.validated.cadence)
  const dayOfWeek = Number(checked.validated.dayOfWeek)

  const description = String(input.description ?? '').trim().slice(0, 1000)
  const feeds = String(input.feeds ?? '').trim().slice(0, 120)
  const offersDelivery = input.offersDelivery ? 1 : 0
  const isActive = input.isActive === false ? 0 : 1

  const created = await db.transaction(async () => {
    const business = await db.selectFrom('businesses')
      .where('slug', '=', String(businessSlug))
      .where('deleted_at', 'is', null)
      .select(['id', 'type'])
      .executeTakeFirst() as { id: number, type: string } | undefined

    if (!business)
      return { ok: false as const, reason: 'No such business.' }
    if (business.type !== 'farm')
      return { ok: false as const, reason: 'Only farms can offer CSA share plans.' }

    const now = new Date().toISOString()
    const inserted = await db.insertInto('csa_plans')
      .values({
        uuid: randomUUID(),
        business_id: Number(business.id),
        name,
        description,
        feeds,
        price_cents: priceCents,
        cadence,
        day_of_week: dayOfWeek,
        offers_delivery: offersDelivery,
        is_active: isActive,
        created_at: now,
        updated_at: now,
      } as never)
      .returning('id')
      .executeTakeFirst() as { id: number } | undefined

    if (!inserted)
      return { ok: false as const, reason: 'Could not create the share plan.' }

    return { ok: true as const, id: Number(inserted.id) }
  }, sqliteWriteOptions())

  if (!created.ok)
    return created

  const season = await seasonFor(businessSlug)
  if (!season)
    return { ok: false, reason: 'Could not reload farm season.' }

  return { ok: true, id: created.id, season }
}

export async function updateCsaPlan(
  businessSlug: string,
  planId: number,
  input: CsaPlanInput,
): Promise<{ ok: true, season: Season } | { ok: false, reason: string }> {
  const result = await db.transaction(async () => {
    const business = await db.selectFrom('businesses')
      .where('slug', '=', String(businessSlug))
      .where('deleted_at', 'is', null)
      .select(['id', 'type'])
      .executeTakeFirst() as { id: number, type: string } | undefined

    if (!business)
      return { ok: false as const, reason: 'No such business.' }
    if (business.type !== 'farm')
      return { ok: false as const, reason: 'Only farms can manage CSA share plans.' }

    const existing = await db.selectFrom('csa_plans')
      .where('id', '=', Number(planId))
      .where('business_id', '=', Number(business.id))
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    if (!existing)
      return { ok: false as const, reason: 'Share plan not found.' }

    const patchPayload: Record<string, unknown> = {}
    if (input.name !== undefined)
      patchPayload.name = String(input.name).trim().slice(0, 120)
    if (input.priceCents !== undefined)
      patchPayload.priceCents = Math.round(Number(input.priceCents))
    if (input.cadence !== undefined)
      patchPayload.cadence = String(input.cadence)
    if (input.dayOfWeek !== undefined)
      patchPayload.dayOfWeek = Math.round(Number(input.dayOfWeek))

    const patchCheck = await validateActionPayload(patchPayload, {
      name: { rule: schema.string(), validator: 'trimmed-text:1,120' },
      priceCents: { rule: schema.number(), validator: 'minor-units:100,200000' },
      cadence: { rule: schema.string(), validator: 'csa-cadence' },
      dayOfWeek: { rule: schema.number().integer().min(0).max(6) },
    })
    if (!patchCheck.valid) {
      if (patchCheck.errors.name)
        return { ok: false as const, reason: 'Give the farm share box a name.' }
      if (patchCheck.errors.priceCents)
        return { ok: false as const, reason: 'Box price must be between 1.00 and 2000.00.' }
      if (patchCheck.errors.cadence)
        return { ok: false as const, reason: 'Cadence must be weekly, biweekly, or monthly.' }
      return { ok: false as const, reason: 'Pick a packing day between Sunday (0) and Saturday (6).' }
    }

    const update: Record<string, unknown> = {}

    if (input.name !== undefined)
      update.name = String(patchCheck.validated.name)

    if (input.description !== undefined)
      update.description = String(input.description).trim().slice(0, 1000)

    if (input.feeds !== undefined)
      update.feeds = String(input.feeds).trim().slice(0, 120)

    if (input.priceCents !== undefined)
      update.price_cents = Number(patchCheck.validated.priceCents)

    if (input.cadence !== undefined)
      update.cadence = String(patchCheck.validated.cadence)

    if (input.dayOfWeek !== undefined)
      update.day_of_week = Number(patchCheck.validated.dayOfWeek)

    if (input.offersDelivery !== undefined)
      update.offers_delivery = input.offersDelivery ? 1 : 0

    if (input.isActive !== undefined)
      update.is_active = input.isActive ? 1 : 0

    if (Object.keys(update).length === 0)
      return { ok: false as const, reason: 'Nothing to change.' }

    update.updated_at = new Date().toISOString()

    await db.updateTable('csa_plans')
      .set(update as never)
      .where('id', '=', Number(planId))
      .where('business_id', '=', Number(business.id))
      .execute()

    return { ok: true as const }
  }, sqliteWriteOptions())

  if (!result.ok)
    return result

  const season = await seasonFor(businessSlug)
  if (!season)
    return { ok: false, reason: 'Could not reload farm season.' }

  return { ok: true, season }
}
