/**
 * What the header's notification popover shows for each notification: where
 * it links, its sentence and how long ago it happened. The header imports
 * this module with `import()` the first time the popover opens, so stx serves
 * it as a file of its own rather than in every page's bundle. That holds only
 * while it imports no runtime module the page also uses (stx keeps a module
 * shared with the page's bundle in that bundle), which is why the header
 * passes in its path, wording and time helpers.
 */
import type { SocialNotification } from '../../app/Actions/Social/notifications'

export interface NotificationRow {
  id: string
  unread: boolean
  actorName: string
  hue: number
  initials: string
  href: string
  text: string
  when: string
}

/** The header's helpers, from `functions/activity` and `functions/i18n`. */
export interface NotificationHelpers {
  say: (key: string, fallback: string) => string
  agoLabel: (at: string, justNow: string) => string
  placePath: (slug: string) => string
  personPath: (handle: string) => string
  communityPath: () => string
}

function hrefOf(note: SocialNotification, helpers: NotificationHelpers): string {
  if (note.kind !== 'follow' && note.placeSlug)
    return helpers.placePath(note.placeSlug)
  return note.actor.handle ? helpers.personPath(note.actor.handle) : helpers.communityPath()
}

function textOf(note: SocialNotification, say: NotificationHelpers['say']): string {
  const place = note.placeName || ''
  if (note.kind === 'follow')
    return say('social.notif_follow', 'started following you')
  if (note.kind === 'answer')
    return `${say('social.notif_answer', 'answered your question at')} ${place}`.trim()
  if (note.kind === 'helpful')
    return `${say('social.notif_helpful', 'found your review helpful at')} ${place}`.trim()
  return place ? `${say('social.notif_owner_reply', 'replied to your review')} (${place})` : say('social.notif_owner_reply', 'replied to your review')
}

export function notificationRows(notes: SocialNotification[], helpers: NotificationHelpers): NotificationRow[] {
  const justNow = helpers.say('activity.just_now', 'just now')
  return notes.map(note => ({
    id: note.id,
    unread: note.unread,
    actorName: note.actor.name,
    hue: note.actor.hue,
    initials: note.actor.initials,
    href: hrefOf(note, helpers),
    text: textOf(note, helpers.say),
    when: helpers.agoLabel(note.at, justNow),
  }))
}
