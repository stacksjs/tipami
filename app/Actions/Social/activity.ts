import { db } from '@stacksjs/database/runtime'
import {
  type ActivityScope,
  checkinActivityRows,
  listActivityRows,
  reviewActivityRows,
} from '../../Queries/Social/activity'
import type { Region } from '../Business/regions'
import { visualFor } from '../Business/identity'
import { customerIdsForBuyer } from '../Visitor/identity'
import { followedTasterIds } from './lists'
import { personMark, publicHandles } from './profile'
import { regionalBusinessIds } from './region'

/**
 * What people have been doing, newest first.
 *
 * Nothing is recorded for this: there is no activity table to drift from what
 * actually happened. An entry is a published review (with the photographs
 * taken for it) or a list somebody made public, read off the rows those
 * already are. Take a review down and it is gone from here in the same moment,
 * because it was never copied anywhere.
 *
 * Saving a place is not on it. That is a note to yourself, and a feed that
 * announces it has stopped being one.
 */

export interface ActivityPerson {
  name: string
  initials: string
  hue: number
  avatar: string
  /** The address of their profile, or null: a guest, or somebody who closed theirs. */
  handle: string | null
}

export interface ActivityPlace {
  slug: string
  name: string
  type: string
  cuisine: string
  city: string
  hue: number
  hueEnd: number
  icon: string
  photo: string
  photoSrcset: string
  photoBlur: string
}

interface ActivityEntry {
  /** Stable across pages: `review-12`, `list-4`, `checkin-7`. */
  id: string
  /** Recommended dish on a lightweight check-in, when provided. */
  dishName?: string
  /** When it happened, as the database wrote it. */
  at: string
  person: ActivityPerson
  excerpt: string
  /** The review is longer than the excerpt. */
  truncated: boolean
  /** The reviewer ordered there through Tipami. */
  verified: boolean
  photos: Array<{ url: string, alt: string }>
  helpfulCount: number
  /** Whether the current viewer has already marked this review helpful. */
  voted: boolean
}

/** Somebody reviewed a place: it has the place and the stars. */
export interface ReviewActivity extends ActivityEntry {
  kind: 'review'
  /** Numeric id of the review, for helpful voting. */
  reviewId: number
  place: ActivityPlace
  rating: number
  list: null
}

/** Somebody published a list: no single place. */
export interface ListActivity extends ActivityEntry {
  kind: 'list'
  reviewId: null
  place: null
  rating: null
  list: { slug: string, title: string, city: string, itemCount: number }
}

/** Somebody ate somewhere, without writing a review. */
export interface CheckinActivity extends ActivityEntry {
  kind: 'checkin'
  reviewId: null
  place: ActivityPlace
  rating: null
  list: null
}

/**
 * One entry of the feed. Its `kind` decides which of `place`, `rating` and
 * `list` it has, so a template that shows a review's place under
 * `item.kind === 'review'` reads a place, not a possible null.
 */
export type ActivityItem = ReviewActivity | ListActivity | CheckinActivity

export interface ActivityQuery {
  region?: Region
  /** Only places in this market (`markets.slug`). */
  market?: string
  /** Only this kind of place: `restaurant`, `cafe`, `farm`... */
  type?: string
  /** Only what this account did: a profile's timeline. */
  authorUserId?: number
  /** Only reviews and lists by people this user follows. */
  followingUserId?: number
  /** Current viewer user id for computing per-review helpful vote state. */
  viewerUserId?: number | null
  /** Current visitor token for computing guest helpful vote state. */
  viewerVisitorToken?: string | null
  offset?: number
  limit?: number
}

const EXCERPT = 280
const MAX_LIMIT = 30
const MAX_OFFSET = 600

function excerptOf(body: string): { excerpt: string, truncated: boolean } {
  const text = body.replace(/\s+/g, ' ').trim()
  if (text.length <= EXCERPT)
    return { excerpt: text, truncated: false }

  // Back to the last whole word, so the cut is not in the middle of one.
  const cut = text.slice(0, EXCERPT)
  const space = cut.lastIndexOf(' ')
  return { excerpt: `${(space > EXCERPT * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`, truncated: true }
}

export async function recentActivity(query: ActivityQuery = {}): Promise<{ items: ActivityItem[], nextOffset: number | null }> {
  const limit = Math.min(Math.max(Math.trunc(Number(query.limit) || 10), 1), MAX_LIMIT)
  const offset = Math.min(Math.max(Math.trunc(Number(query.offset) || 0), 0), MAX_OFFSET)
  // One more than a page from each source, so the merge knows whether another page exists.
  const reach = offset + limit + 1

  let followedIds: number[] | null = null
  if (query.followingUserId) {
    followedIds = await followedTasterIds(query.followingUserId)
    if (followedIds.length === 0)
      return { items: [], nextOffset: null }
  }

  const scope: ActivityScope = { query, followedIds, regionPlaces: (query.region && await regionalBusinessIds(query.region)) || '' }
  const reviewRows = await reviewActivityRows(scope, reach)
  // Filtering by a single place type (e.g. "Coffee") focuses on place reviews only.
  const listRows = query.type ? [] : await listActivityRows(scope, reach)
  const checkinRows = await checkinActivityRows(scope, reach).catch(() => [])

  const merged = [
    ...reviewRows.map(row => ({ kind: 'review' as const, at: String(row.created_at ?? ''), id: Number(row.id), row })),
    ...listRows.map(row => ({ kind: 'list' as const, at: String(row.created_at ?? ''), id: Number(row.id), row })),
    ...checkinRows.map(row => ({ kind: 'checkin' as const, at: String(row.created_at ?? ''), id: Number(row.id), row })),
  ].sort((a, b) => b.at.localeCompare(a.at) || a.kind.localeCompare(b.kind) || b.id - a.id)

  const page = merged.slice(offset, offset + limit)
  const hasMore = merged.length > offset + limit

  const extras = await reviewExtras(page.filter(entry => entry.kind === 'review').map(entry => entry.id), query)
  const handles = await publicHandles(page.map(entry => Number(entry.kind === 'review' ? entry.row.author_user_id : entry.row.user_id) || 0))
  const items = page.map(entry => activityItem(entry, handles, extras))

  return { items, nextOffset: hasMore ? offset + limit : null }
}

type Row = Record<string, unknown>

interface ReviewExtras {
  photosByReview: Map<number, Array<{ url: string, alt: string }>>
  votedReviewIds: Set<number>
}

/** The photos on the page's reviews, and which of them the reader already marked helpful. */
async function reviewExtras(reviewIds: number[], query: ActivityQuery): Promise<ReviewExtras> {
  const photosByReview = new Map<number, Array<{ url: string, alt: string }>>()
  const votedReviewIds = new Set<number>()
  if (reviewIds.length === 0)
    return { photosByReview, votedReviewIds }

  const photoRows = await db.selectFrom('review_photos')
    .select(['business_review_id', 'url', 'alt'])
    .where('business_review_id', 'in', reviewIds)
    .orderBy('position', 'asc')
    .orderBy('id', 'asc')
    .execute()
  for (const photo of photoRows) {
    const reviewId = Number(photo.business_review_id)
    const list = photosByReview.get(reviewId) ?? []
    list.push({ url: String(photo.url), alt: String(photo.alt ?? '') })
    photosByReview.set(reviewId, list)
  }

  if (query.viewerUserId || query.viewerVisitorToken) {
    // Reading the feed only looks the reader up: a GET never creates a customer.
    const viewerCustomerIds = await customerIdsForBuyer(query.viewerVisitorToken || undefined, query.viewerUserId ?? undefined).catch(() => [] as number[])
    if (viewerCustomerIds.length > 0) {
      const voteRows = await db.selectFrom('review_votes')
        .select('business_review_id')
        .where('customer_id', 'in', viewerCustomerIds)
        .where('helpful', '=', 1)
        .where('business_review_id', 'in', reviewIds)
        .execute()
      for (const vote of voteRows)
        votedReviewIds.add(Number(vote.business_review_id))
    }
  }

  return { photosByReview, votedReviewIds }
}

/** The place a review or a check-in is about, with its look. */
function activityPlace(row: Row): ActivityPlace {
  const visual = visualFor({ name: row.business_name, slug: row.slug, type: row.type, cuisine: row.cuisine })
  return {
    slug: String(row.slug),
    name: String(row.business_name),
    type: String(row.type ?? ''),
    cuisine: String(row.cuisine ?? ''),
    city: String(row.city ?? ''),
    hue: visual.hue,
    hueEnd: visual.hueEnd,
    icon: visual.icon,
    photo: visual.photo,
    photoSrcset: visual.photoSrcset,
    photoBlur: visual.photoBlur,
  }
}

function activityItem(
  { kind, id, at, row }: { kind: 'review' | 'list' | 'checkin', id: number, at: string, row: Row },
  handles: Awaited<ReturnType<typeof publicHandles>>,
  { photosByReview, votedReviewIds }: ReviewExtras,
): ActivityItem {
  const name = String(row.author_name ?? 'Guest') || 'Guest'
  const userId = Number(kind === 'review' ? row.author_user_id : row.user_id) || 0
  const person: ActivityPerson = { name, ...personMark(name), handle: handles.get(userId) ?? null }

  if (kind === 'list') {
    return {
      id: `list-${id}`,
      kind,
      reviewId: null,
      at,
      person,
      place: null,
      rating: null,
      excerpt: '',
      truncated: false,
      verified: false,
      photos: [],
      helpfulCount: 0,
      voted: false,
      list: { slug: String(row.slug), title: String(row.title), city: String(row.city ?? ''), itemCount: Number(row.item_count ?? 0) },
    }
  }

  if (kind === 'checkin') {
    return {
      id: `checkin-${id}`,
      kind,
      reviewId: null,
      dishName: String(row.dish_name ?? ''),
      at,
      person,
      place: activityPlace(row),
      rating: null,
      excerpt: String(row.note ?? ''),
      truncated: false,
      verified: false,
      photos: [],
      helpfulCount: 0,
      voted: false,
      list: null,
    }
  }

  return {
    id: `review-${id}`,
    kind,
    reviewId: id,
    at,
    person,
    place: activityPlace(row),
    rating: Number(row.rating ?? 0),
    ...excerptOf(String(row.body ?? '')),
    verified: row.order_id != null,
    photos: photosByReview.get(id) ?? [],
    helpfulCount: Number(row.helpful_count ?? 0),
    voted: votedReviewIds.has(id),
    list: null,
  }
}
