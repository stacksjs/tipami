import { db, sql } from '@stacksjs/database/runtime'
import { recentPlaceCheckin, visiblePlaceCheckins } from '../../Queries/Social/checkins'
import { personMark, publicHandles } from './profile'
import { t } from '../Locale/translate'

/**
 * Lightweight 1-tap "Ate here" / dish recommendation check-ins.
 *
 * Lower friction than writing a full review: diners tap once on a place (or a
 * favorite dish there) so friends who follow them see where they actually ate.
 */

export interface PlaceCheckinView {
  id: number
  at: string
  dishName: string
  note: string
  /** The reader's own, which they can take back. */
  mine: boolean
  person: {
    name: string
    initials: string
    hue: number
    avatar: string
    handle: string | null
  }
}

export async function createPlaceCheckin(
  userId: number,
  businessSlug: string,
  input: { dishName?: string, note?: string } = {},
): Promise<{ ok: true, checkin: PlaceCheckinView } | { ok: false, status: 404 | 422, reason: string }> {
  const biz = await db.selectFrom('businesses').select('id')
    .where('slug', '=', businessSlug).where('deleted_at', 'is', null).executeTakeFirst()
  if (!biz)
    return { ok: false, status: 404, reason: t('refusals.place_not_listed') }

  const businessId = Number(biz.id)
  const dishName = String(input.dishName ?? '').trim().slice(0, 120)
  const note = String(input.note ?? '').trim().slice(0, 240)

  const [recent] = await recentPlaceCheckin(userId, businessId)

  let checkinId: number
  if (recent) {
    checkinId = Number(recent.id)
    await db.updateTable('place_checkins')
      .set({ dish_name: dishName, note, created_at: sql`CURRENT_TIMESTAMP` })
      .where('id', '=', checkinId).execute()
  }
  else {
    const created = await db.insertInto('place_checkins')
      .values({ user_id: userId, business_id: businessId, dish_name: dishName, note })
      .returning('id').executeTakeFirstOrThrow()
    checkinId = Number(created.id)
  }

  const row = await db.selectFrom('place_checkins')
    .innerJoin('users', 'users.id', '=', 'place_checkins.user_id')
    .select(['place_checkins.created_at', 'place_checkins.dish_name', 'place_checkins.note', 'users.name'])
    .where('place_checkins.id', '=', checkinId).executeTakeFirst()

  const handles = await publicHandles([userId])
  const name = String(row?.name ?? 'Taster')
  return {
    ok: true,
    checkin: {
      id: checkinId,
      at: String(row?.created_at ?? new Date().toISOString()),
      dishName: String(row?.dish_name ?? ''),
      note: String(row?.note ?? ''),
      mine: true,
      person: {
        name,
        ...personMark(name),
        handle: handles.get(userId) ?? null,
      },
    },
  }
}

/** Take back one's own check-in. Where somebody ate is theirs to unsay. */
export async function removePlaceCheckin(userId: number, checkinId: number): Promise<boolean> {
  const removed = await db.deleteFrom('place_checkins')
    .where('id', '=', checkinId).where('user_id', '=', userId)
    .returning('id').executeTakeFirst()
  return !!removed
}

/**
 * Who said they ate here lately. A closed profile is closed here too: only its
 * owner still sees those entries, the latest of them first so it can be taken
 * back.
 */
export async function placeCheckinsFor(businessSlug: string, limit = 10, viewerUserId: number | null = null): Promise<PlaceCheckinView[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 30)
  const items = await visiblePlaceCheckins(businessSlug, viewerUserId ?? 0, safeLimit)

  const handles = await publicHandles(items.map(r => Number(r.user_id)))

  return items.map((r) => {
    const name = String(r.name ?? 'Taster')
    return {
      id: Number(r.id),
      at: String(r.created_at ?? ''),
      dishName: String(r.dish_name ?? ''),
      note: String(r.note ?? ''),
      mine: viewerUserId !== null && Number(r.user_id) === viewerUserId,
      person: {
        name,
        ...personMark(name),
        handle: handles.get(Number(r.user_id)) ?? null,
      },
    }
  })
}
