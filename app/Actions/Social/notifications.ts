import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import {
  answerNotifications,
  followNotifications,
  helpfulNotifications,
  ownerReplyNotifications,
  storeLastRead,
} from '../../Queries/Social/notifications'
import { surplusDropsFor } from '../Business/surplus-schedule'
import { personMark, publicHandles } from './profile'

/**
 * Derived social notifications inbox.
 *
 * Notifications are queried live from the underlying social tables so there is
 * never a stale notification row when a follow, answer, or helpful vote is
 * undone. Only the per-user read timestamp lives in `social_notifications_read`.
 */

export interface SocialNotification {
  id: string
  kind: 'follow' | 'answer' | 'helpful' | 'owner_reply' | 'surplus_drop'
  at: string
  unread: boolean
  actor: {
    name: string
    initials: string
    hue: number
    avatar: string
    handle: string | null
  }
  placeSlug: string | null
  placeName: string | null
  excerpt: string
}

export async function socialNotificationsFor(
  userId: number,
  limit = 20,
): Promise<{ items: SocialNotification[], unreadCount: number, lastReadAt: string | null }> {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 50)

  const readRow = await db.selectFrom('social_notifications_read').select('last_read_at')
    .where('user_id', '=', userId).executeTakeFirst()
  const lastReadAt = readRow?.last_read_at ? String(readRow.last_read_at) : null

  const [followRows, answerRows, helpfulRows, ownerReplyRows, drops] = await Promise.all([
    followNotifications(userId, safeLimit),
    answerNotifications(userId, safeLimit),
    helpfulNotifications(userId, safeLimit),
    ownerReplyNotifications(userId, safeLimit),
    surplusDropsFor(userId, safeLimit),
  ])

  const raw: Array<{
    id: string
    kind: SocialNotification['kind']
    at: string
    actorUserId: number
    actorName: string
    placeSlug: string | null
    placeName: string | null
    excerpt: string
  }> = [
    ...followRows.map(r => ({
      id: `follow-${r.id}`,
      kind: 'follow' as const,
      at: String(r.at ?? ''),
      actorUserId: Number(r.actor_user_id ?? 0),
      actorName: String(r.actor_name ?? 'A taster'),
      placeSlug: null,
      placeName: null,
      excerpt: '',
    })),
    ...answerRows.map(r => ({
      id: `answer-${r.id}`,
      kind: 'answer' as const,
      at: String(r.at ?? ''),
      actorUserId: Number(r.actor_user_id ?? 0),
      actorName: String(r.actor_name ?? 'A diner'),
      placeSlug: r.place_slug ? String(r.place_slug) : null,
      placeName: r.place_name ? String(r.place_name) : null,
      excerpt: String(r.excerpt ?? '').slice(0, 140),
    })),
    ...helpfulRows.map(r => ({
      id: `helpful-${r.id}`,
      kind: 'helpful' as const,
      at: String(r.at ?? ''),
      actorUserId: Number(r.actor_user_id ?? 0),
      actorName: String(r.actor_name ?? 'A diner'),
      placeSlug: r.place_slug ? String(r.place_slug) : null,
      placeName: r.place_name ? String(r.place_name) : null,
      excerpt: String(r.excerpt ?? '').slice(0, 120),
    })),
    ...ownerReplyRows.map(r => ({
      id: `owner-reply-${r.id}`,
      kind: 'owner_reply' as const,
      at: String(r.at ?? ''),
      actorUserId: 0,
      actorName: String(r.actor_name ?? 'Kitchen'),
      placeSlug: r.place_slug ? String(r.place_slug) : null,
      placeName: r.place_name ? String(r.place_name) : null,
      excerpt: String(r.excerpt ?? '').slice(0, 140),
    })),
  ]

  raw.push(...drops.map(drop => ({
    id: `surplus-${drop.bagId}-${drop.at.toISOString().slice(0, 10)}`,
    kind: 'surplus_drop' as const,
    at: drop.at.toISOString(),
    actorUserId: 0,
    actorName: drop.placeName,
    placeSlug: drop.placeSlug,
    placeName: drop.placeName,
    excerpt: drop.title.slice(0, 140),
  })))

  // The tables write their times in two formats, which do not compare as text.
  for (const entry of raw)
    entry.at = (parseSqlDateTime(entry.at) ?? new Date(0)).toISOString()
  const readUntil = parseSqlDateTime(lastReadAt)?.toISOString() ?? null

  raw.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
  const sliced = raw.slice(0, safeLimit)
  const handles = await publicHandles(sliced.map(item => item.actorUserId).filter(Boolean))

  let unreadCount = 0
  const items: SocialNotification[] = sliced.map((entry) => {
    const unread = !readUntil || entry.at > readUntil
    if (unread)
      unreadCount++
    return {
      id: entry.id,
      kind: entry.kind,
      at: entry.at,
      unread,
      actor: {
        name: entry.actorName,
        ...personMark(entry.actorName),
        handle: entry.actorUserId ? (handles.get(entry.actorUserId) ?? null) : null,
      },
      placeSlug: entry.placeSlug,
      placeName: entry.placeName,
      excerpt: entry.excerpt,
    }
  })

  return { items, unreadCount, lastReadAt }
}

export async function markSocialNotificationsRead(userId: number): Promise<{ ok: true, lastReadAt: string }> {
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
  await storeLastRead(userId, now)
  return { ok: true, lastReadAt: now }
}
