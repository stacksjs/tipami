/**
 * What the header's notification popover shows for each notification: where
 * it links, its sentence and how long ago it happened. The header imports
 * this module with `import()` the first time the popover opens, so stx serves
 * it as a file of its own rather than in every page's bundle. Its path,
 * wording and time helpers are read from the page's bundle, which already
 * carries them, rather than bundled again.
 */
import type { SocialNotification } from '../../app/Actions/Social/notifications'
import { agoLabel, communityPath, personPath, placePath } from '../functions/activity'
import { say } from '../functions/i18n'

export interface NotificationRow {
  id: string
  unread: boolean
  actorName: string
  hue: number
  initials: string
  avatar: string
  href: string
  text: string
  when: string
}

function hrefOf(note: SocialNotification): string {
  if (note.kind !== 'follow' && note.placeSlug)
    return placePath(note.placeSlug)
  return note.actor.handle ? personPath(note.actor.handle) : communityPath()
}

function textOf(note: SocialNotification): string {
  const place = note.placeName || ''
  if (note.kind === 'follow')
    return say('social.notif_follow', 'started following you')
  if (note.kind === 'answer')
    return `${say('social.notif_answer', 'answered your question at')} ${place}`.trim()
  if (note.kind === 'helpful')
    return `${say('social.notif_helpful', 'found your review helpful at')} ${place}`.trim()
  if (note.kind === 'surplus_drop')
    return `${say('social.notif_surplus_drop', 'has a rescue bag for you:')} ${note.excerpt}`.trim()
  return place ? `${say('social.notif_owner_reply', 'replied to your review')} (${place})` : say('social.notif_owner_reply', 'replied to your review')
}

export function notificationRows(notes: SocialNotification[]): NotificationRow[] {
  const justNow = say('activity.just_now', 'just now')
  return notes.map(note => ({
    id: note.id,
    unread: note.unread,
    actorName: note.actor.name,
    hue: note.actor.hue,
    initials: note.actor.initials,
    avatar: note.actor.avatar,
    href: hrefOf(note),
    text: textOf(note),
    when: agoLabel(note.at, justNow),
  }))
}
