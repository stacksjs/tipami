import { db, sqlDateTime, sqliteWriteOptions } from '@stacksjs/database'
import type { SimplePaginator } from '@stacksjs/pagination'
import { toSimplePaginator } from '@stacksjs/pagination'
import type { Viewer } from '../Account/access'
import { canActOnBusiness } from '../Account/access'
import { t } from '../Locale/translate'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'
import { storedTags } from './rating-tags'
import { publicHandles } from '../Social/profile'

/**
 * Writing, rating and answering reviews.
 *
 * The rule that shapes this file: **a review can only be written about one of
 * the invented partner businesses.** The listings are real places taken from
 * open data; they agreed to nothing, and a demo that lets strangers publish
 * opinions attached to a real restaurant's name is not a demo, it is a small
 * defamation engine. The guard lives here rather than in the template, because
 * a hidden button is not a rule.
 */

export interface ReviewInput {
  businessSlug: string
  visitorToken: unknown
  userId?: number | null
  authorName: string
  rating: number
  title: string
  body: string
  dishes?: string
  visitedAt?: string
}

export interface ReviewResult {
  ok: boolean
  reviewId?: number
  verified?: boolean
  /** Written without an order that proves the visit: waiting for a moderator, seen only by its author. */
  held?: boolean
  reason?: string
}

export async function submitReview(input: ReviewInput): Promise<ReviewResult> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', String(input.businessSlug))
    .select(['id', 'name', 'is_partner'])
    .executeTakeFirst() as { id: number, name: string, is_partner: number } | undefined

  if (!business)
    return { ok: false, reason: 'That business is not listed.' }

  if (Number(business.is_partner) !== 1) {
    return {
      ok: false,
      reason: `${business.name} is a real place listed from open data. Tipami will not publish invented reviews about it.`,
    }
  }

  const rating = Math.round(Number(input.rating))

  if (!Number.isFinite(rating) || rating < 1 || rating > 5)
    return { ok: false, reason: 'A rating is one to five stars.' }

  const title = String(input.title ?? '').trim().slice(0, 120)
  const body = String(input.body ?? '').trim().slice(0, 4000)

  // Long enough to say something. A one-word review is a rating with extra
  // steps, and the rating is already captured.
  if (body.length < 20)
    return { ok: false, reason: 'Say a little more than that: twenty characters at least.' }

  const customerId = await customerForBuyer(input.visitorToken, input.userId, input.authorName)

  if (!customerId)
    return { ok: false, reason: 'Could not identify this browser. Enable cookies and try again.' }

  const customerIds = input.userId ? await customerIdsForBuyer(input.visitorToken, input.userId) : [customerId]
  const already = await db.selectFrom('business_reviews')
    .where('business_id', '=', Number(business.id))
    .where('customer_id', 'in', customerIds)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (already)
    return { ok: false, reason: 'You have already reviewed this place.' }

  // A review is published, and marked as from a customer, only when an order
  // from this business that reached its buyer proves the visit. Anyone can
  // mint browser tokens, so a review without one waits for a moderator: its
  // author sees it, nobody else does, and it does not move the rating.
  const order = await verifiedOrderFor(customerIds, Number(business.id))
  const uuid = crypto.randomUUID()

  await db.insertInto('business_reviews').values({
    uuid,
    business_id: Number(business.id),
    customer_id: customerId,
    order_id: order,
    rating,
    title,
    body,
    dishes: String(input.dishes ?? '').trim().slice(0, 200),
    owner_response: '',
    owner_responded_at: null,
    helpful_count: 0,
    is_published: order === null ? 0 : 1,
    held_at: order === null ? sqlDateTime() : null,
    visited_at: input.visitedAt ? String(input.visitedAt).slice(0, 10) : null,
  } as never).executeTakeFirst()

  const created = await db.selectFrom('business_reviews')
    .where('uuid', '=', uuid)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (order !== null)
    await recomputeRating(Number(business.id))

  return { ok: true, reviewId: Number(created?.id ?? 0), verified: order !== null, held: order === null }
}

export interface OrderReviewInput {
  orderId: number
  businessId: number
  /** The customer the order belongs to, and every customer row that is the same person. */
  customerId: number
  customerIds: number[]
  rating: number
  /** Optional here: the stars and the tags are already an answer. */
  body: string
  /** Tag keys, already checked against the list the rating allows. */
  tags: string[]
}

/**
 * The review an order's rating leaves behind.
 *
 * Rating an order is reviewing the restaurant with the proof attached, so it
 * is written here, under the same rules as a review typed on the place page:
 * only a partner business can be reviewed, a person has one review per place,
 * and the business's average is worked out again from the rows.
 *
 * Two things differ, both because of where it comes from. The text is
 * optional, since stars and a few chosen words say something on their own -
 * but text that is given still has to say something, by the same twenty
 * characters. And a person who has reviewed this place before is not refused:
 * they are rating a newer order, so their one review is brought up to date
 * and tied to the order it now describes.
 *
 * Runs inside the caller's transaction.
 */
export async function saveOrderReview(input: OrderReviewInput): Promise<ReviewResult> {
  const business = await db.selectFrom('businesses')
    .where('id', '=', Number(input.businessId))
    .select(['id', 'name', 'is_partner'])
    .executeTakeFirst() as { id: number, name: string, is_partner: number } | undefined

  if (!business)
    return { ok: false, reason: 'That business is not listed.' }

  if (Number(business.is_partner) !== 1) {
    return {
      ok: false,
      reason: `${business.name} is a real place listed from open data. Tipami will not publish invented reviews about it.`,
    }
  }

  const rating = Math.round(Number(input.rating))

  if (!Number.isFinite(rating) || rating < 1 || rating > 5)
    return { ok: false, reason: t('rating.stars_required') }

  const body = String(input.body ?? '').trim().slice(0, 4000)

  if (body.length > 0 && body.length < 20)
    return { ok: false, reason: t('rating.body_too_short') }

  const customerIds = input.customerIds.length ? input.customerIds : [input.customerId]
  const forOrder = await db.selectFrom('business_reviews')
    .where('order_id', '=', Number(input.orderId))
    .select(['id', 'body', 'is_published', 'held_at'])
    .executeTakeFirst() as { id: number, body: string, is_published?: number, held_at?: string | null } | undefined
  const existing = forOrder ?? await db.selectFrom('business_reviews')
    .where('business_id', '=', Number(business.id))
    .where('customer_id', 'in', customerIds)
    .select(['id', 'body', 'is_published', 'held_at'])
    .orderBy('id', 'desc')
    .executeTakeFirst() as { id: number, body: string, is_published?: number, held_at?: string | null } | undefined

  const tags = JSON.stringify(input.tags)

  if (existing) {
    // A review held for want of an order is published now that one proves the
    // visit. One a moderator hid (unpublished and not held) stays hidden.
    const held = Boolean(existing.held_at)
    const keepPublished = held || Number(existing.is_published ?? 1) !== 0 ? 1 : 0
    await db.updateTable('business_reviews')
      .set({
        order_id: Number(input.orderId),
        rating,
        // Words written earlier are kept when this rating brings none of its own.
        body: body || String(existing.body ?? ''),
        tags,
        is_published: keepPublished,
        held_at: null,
      } as never)
      .where('id', '=', Number(existing.id))
      .execute()

    await recomputeRating(Number(business.id))

    return { ok: true, reviewId: Number(existing.id), verified: true }
  }

  const uuid = crypto.randomUUID()

  await db.insertInto('business_reviews').values({
    uuid,
    business_id: Number(business.id),
    customer_id: Number(input.customerId),
    order_id: Number(input.orderId),
    rating,
    title: '',
    body,
    dishes: '',
    tags,
    owner_response: '',
    owner_responded_at: null,
    helpful_count: 0,
    is_published: 1,
    visited_at: null,
  } as never).executeTakeFirst()

  const created = await db.selectFrom('business_reviews')
    .where('uuid', '=', uuid)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  await recomputeRating(Number(business.id))

  return { ok: true, reviewId: Number(created?.id ?? 0), verified: true }
}

/**
 * Vote a review useful, or take the vote back.
 *
 * Pressing it twice removes the vote rather than adding a second one, which is
 * what the button's own state implies it does.
 */
export async function voteOnReview(reviewId: number, visitorToken: unknown, helpful = true, userId?: number | null): Promise<{ ok: boolean, voted?: boolean, helpfulCount?: number, reason?: string }> {
  // Only a review everyone can read can be found useful.
  const review = await db.selectFrom('business_reviews')
    .where('id', '=', Number(reviewId))
    .where('is_published', '=', 1)
    .select(['id', 'business_id', 'customer_id'])
    .executeTakeFirst() as { id: number, business_id: number, customer_id: number } | undefined

  if (!review)
    return { ok: false, reason: 'No such review.' }

  const customerId = await customerForBuyer(visitorToken, userId)

  if (!customerId)
    return { ok: false, reason: 'Could not identify this browser.' }

  const customerIds = userId ? await customerIdsForBuyer(visitorToken, userId) : [customerId]

  if (customerIds.includes(Number(review.customer_id)))
    return { ok: false, reason: 'You cannot vote on your own review.' }

  // The read and the write are one IMMEDIATE transaction, so two presses at
  // once are taken one after the other: the second sees the first's vote and
  // takes it back, as a second press does. The unique index on
  // (business_review_id, customer_id) is the backstop, and the insert ignores
  // a vote that is already there rather than failing on it.
  return await db.transaction(async () => {
    const vote = await db.selectFrom('review_votes')
      .where('business_review_id', '=', Number(reviewId))
      .where('customer_id', 'in', customerIds)
      .select(['id'])
      .executeTakeFirst()

    if (vote) {
      await db.deleteFrom('review_votes')
        .where('business_review_id', '=', Number(reviewId))
        .where('customer_id', 'in', customerIds)
        .execute()
    }
    else {
      await db.unsafe(
        'INSERT OR IGNORE INTO review_votes (uuid, business_review_id, customer_id, helpful) VALUES (?, ?, ?, ?)',
        [crypto.randomUUID(), Number(reviewId), customerId, helpful ? 1 : 0],
      ).execute()
    }

    const helpfulCount = await countVotes(Number(reviewId))

    // The column stays as the denormalized total the listing pages read, but it
    // is written from the rows rather than incremented, so it cannot drift.
    await db.updateTable('business_reviews')
      .set({ helpful_count: helpfulCount } as never)
      .where('id', '=', Number(reviewId))
      .execute()

    return { ok: true, voted: !vote, helpfulCount }
  }, sqliteWriteOptions())
}

/**
 * The owner's reply, one per review.
 *
 * There are no merchant accounts in this demo, so ownership is asserted by
 * arriving through the merchant surface for that business rather than proven.
 * That is stated plainly instead of dressed up: a real deployment gates this
 * on the team that owns the business, and the shape of the call does not change.
 */
export async function respondToReview(reviewId: number, businessSlug: string, text: string, viewer?: Viewer): Promise<{ ok: boolean, reason?: string }> {
  if (viewer && !await canActOnBusiness(viewer, String(businessSlug), 'business.manage'))
    return { ok: false, reason: 'You do not have permission to reply for this business.' }

  const review = await db.selectFrom('business_reviews')
    .where('id', '=', Number(reviewId))
    .select(['id', 'business_id'])
    .executeTakeFirst() as { id: number, business_id: number } | undefined

  if (!review)
    return { ok: false, reason: 'No such review.' }

  const business = await db.selectFrom('businesses')
    .where('slug', '=', String(businessSlug))
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (!business || Number(business.id) !== Number(review.business_id))
    return { ok: false, reason: 'That review belongs to a different business.' }

  const response = String(text ?? '').trim().slice(0, 1500)

  if (response.length < 10)
    return { ok: false, reason: 'A reply that short reads worse than no reply.' }

  await db.updateTable('business_reviews')
    .set({ owner_response: response, owner_responded_at: new Date().toISOString() } as never)
    .where('id', '=', Number(reviewId))
    .execute()

  return { ok: true }
}

export interface ReviewStats {
  count: number
  average: number
  /** Five buckets, one star to five, in that order. */
  distribution: number[]
}

/** The bar chart next to the average, which one number cannot replace. */
export async function statsFor(businessId: number): Promise<ReviewStats> {
  const rows = await db.selectFrom('business_reviews')
    .where('business_id', '=', Number(businessId))
    .where('is_published', '=', 1)
    .select(['rating'])
    .execute() as Array<{ rating: number }>

  const distribution = [0, 0, 0, 0, 0]

  for (const row of rows) {
    const index = Math.min(5, Math.max(1, Number(row.rating))) - 1
    distribution[index] = (distribution[index] ?? 0) + 1
  }

  const total = rows.reduce((sum, row) => sum + Number(row.rating), 0)

  return {
    count: rows.length,
    average: rows.length === 0 ? 0 : Math.round((total / rows.length) * 10) / 10,
    distribution,
  }
}

export type ReviewOrder = 'newest' | 'highest' | 'lowest' | 'helpful'

export const REVIEW_ORDERS: readonly ReviewOrder[] = ['newest', 'highest', 'lowest', 'helpful']

/** How many reviews one page of a place's list carries. */
export const REVIEWS_PER_PAGE = 10

export interface ReviewPageOptions {
  page?: unknown
  perPage?: unknown
  sort?: unknown
  query?: unknown
}

const REVIEW_ORDER_SQL: Record<ReviewOrder, string> = {
  newest: 'r.id DESC',
  highest: 'r.rating DESC, r.id DESC',
  lowest: 'r.rating ASC, r.id DESC',
  helpful: 'r.helpful_count DESC, r.id DESC',
}

export type ReviewView = Awaited<ReturnType<typeof reviewViews>>[number]

/**
 * One page of a business's reviews, with this visitor's own votes marked.
 *
 * Ordered and searched in the database, so a place with a thousand reviews
 * sends ten and the reader asks for more. The page is the canonical simple
 * paginator: `has_more_pages` is worked out by asking for one row more than
 * the page holds, with no count query.
 */
export async function reviewsFor(businessId: number, visitorToken?: unknown, userId?: number | null, options: ReviewPageOptions = {}): Promise<SimplePaginator<ReviewView>> {
  const perPage = Math.min(Math.max(Math.trunc(Number(options.perPage) || REVIEWS_PER_PAGE), 1), 50)
  const page = Math.min(Math.max(Math.trunc(Number(options.page) || 1), 1), 10_000)
  const sort = REVIEW_ORDERS.includes(options.sort as ReviewOrder) ? options.sort as ReviewOrder : 'newest'
  const needle = String(options.query ?? '').trim().slice(0, 80)
  const like = `%${needle.replace(/[\\%_]/g, '\\$&')}%`

  // The reader's own review waiting for a moderator is shown to them, and to nobody else.
  const customerIds = await customerIdsForBuyer(visitorToken, userId)
  const own = customerIds.length > 0
    ? `OR (r.held_at IS NOT NULL AND r.customer_id IN (${customerIds.map(() => '?').join(',')}))`
    : ''

  const rows = await db.unsafe(`
    SELECT r.*, c.name AS author_name, c.user_id AS author_user_id
    FROM business_reviews r
    LEFT JOIN customers c ON c.id = r.customer_id
    WHERE r.business_id = ? AND (r.is_published = 1 ${own})
      ${needle ? "AND (r.title LIKE ? ESCAPE '\\' OR r.body LIKE ? ESCAPE '\\' OR r.dishes LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')" : ''}
    ORDER BY ${REVIEW_ORDER_SQL[sort]}
    LIMIT ? OFFSET ?
  `, [Number(businessId), ...customerIds, ...(needle ? [like, like, like, like] : []), perPage + 1, (page - 1) * perPage]).execute() as unknown as Array<Record<string, unknown>>

  const hasMore = rows.length > perPage
  const data = await reviewViews(rows.slice(0, perPage), customerIds)

  return toSimplePaginator({ data, meta: { perPage, page, hasMore } })
}

/** Whether this reader has a review of this place, on whichever page it falls. */
export async function hasReviewed(businessId: number, visitorToken?: unknown, userId?: number | null): Promise<boolean> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)
  if (customerIds.length === 0)
    return false
  const row = await db.selectFrom('business_reviews')
    .where('business_id', '=', Number(businessId))
    .where('customer_id', 'in', customerIds)
    .select(['id'])
    .executeTakeFirst()
  return Boolean(row)
}

/** The rows of one page as the reader sees them: a fixed number of queries, whatever the page holds. */
async function reviewViews(rows: Array<Record<string, unknown>>, customerIds: number[]) {
  const reviewIds = rows.map(row => Number(row.id))
  if (reviewIds.length === 0)
    return []

  const [votes, photoRows, handles] = await Promise.all([
    customerIds.length > 0
      ? db.selectFrom('review_votes')
          .where('customer_id', 'in', customerIds)
          .where('business_review_id', 'in', reviewIds)
          .select(['business_review_id'])
          .execute() as Promise<Array<{ business_review_id: number }>>
      : Promise.resolve([]),
    // The photographs taken for each review, in the order they were added.
    db.selectFrom('review_photos')
      .where('business_review_id', 'in', reviewIds)
      .orderBy('position', 'asc')
      .select(['business_review_id', 'url', 'alt'])
      .execute() as Promise<Array<{ business_review_id: number, url: string, alt: string | null }>>,
    // An account has a profile its reviews are gathered on; a guest does not.
    publicHandles(rows.map(row => Number(row.author_user_id) || 0)),
  ])

  const mine = new Set(votes.map(row => Number(row.business_review_id)))
  const photosByReview = new Map<number, Array<{ url: string, alt: string }>>()
  for (const photo of photoRows) {
    const list = photosByReview.get(Number(photo.business_review_id)) ?? []
    list.push({ url: String(photo.url), alt: String(photo.alt ?? '') })
    photosByReview.set(Number(photo.business_review_id), list)
  }

  return rows.map((row) => {
    const authorName = String(row.author_name ?? 'Guest')
    return {
      id: Number(row.id),
      authorHandle: handles.get(Number(row.author_user_id) || 0) ?? null,
      photos: photosByReview.get(Number(row.id)) ?? [],
      rating: Number(row.rating),
      title: String(row.title ?? ''),
      body: String(row.body ?? ''),
      dishes: String(row.dishes ?? ''),
      // The words picked when rating an order, in the reader's language. The
      // keys stay in the row; a tag is translated where it is read.
      tagLabels: storedTags(row.tags).map(tag => t(`rating.tag_${tag}`)),
      ownerResponse: String(row.owner_response ?? ''),
      helpfulCount: Number(row.helpful_count ?? 0),
      verified: row.order_id != null,
      authorName,
      ...authorMark(authorName),
      visitedAt: row.visited_at ?? null,
      createdAt: row.created_at ?? null,
      votedByMe: mine.has(Number(row.id)),
      mine: customerIds.includes(Number(row.customer_id)),
      held: Number(row.is_published) !== 1 && Boolean(row.held_at),
    }
  })
}

async function countVotes(reviewId: number): Promise<number> {
  const rows = await db.unsafe('SELECT COUNT(*) AS total FROM review_votes WHERE business_review_id = ? AND helpful = 1', [Number(reviewId)])
    .execute() as unknown as Array<{ total?: number }>

  return Number(rows[0]?.total ?? 0)
}

/** An order this customer placed at this business that reached them: delivered, collected or served. */
async function verifiedOrderFor(customerIds: number[], businessId: number): Promise<number | null> {
  const row = await db.selectFrom('orders')
    .where('customer_id', 'in', customerIds)
    .where('business_id', '=', businessId)
    .where('status', 'in', ['DELIVERED', 'COMPLETED'])
    .orderBy('id', 'desc')
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  return row ? Number(row.id) : null
}

/** The business's average and count, worked out again from its published reviews. */
export async function recomputeRating(businessId: number): Promise<void> {
  const stats = await statsFor(businessId)

  await db.updateTable('businesses')
    .set({ rating_average: stats.average, rating_count: stats.count } as never)
    .where('id', '=', businessId)
    .execute()
}

/**
 * A reviewer's initials and colour.
 *
 * The same derivation the businesses use, one scale down. A column of reviews
 * with no faces reads as a wall of text, and this is the honest version of a
 * face: a person's initials in a colour that is theirs, rather than a stock
 * portrait of somebody who never wrote it.
 */
function authorMark(name: string): { authorHue: number, authorInitials: string } {
  let hash = 5381

  for (let index = 0; index < name.length; index++)
    hash = ((hash << 5) + hash + name.charCodeAt(index)) >>> 0

  const words = name.split(/\s+/).filter(Boolean)

  const initials = words.length > 1
    ? `${words[0]![0]}${words[1]![0]}`.toUpperCase()
    : name.slice(0, 2).toUpperCase()

  return { authorHue: hash % 360, authorInitials: initials || '??' }
}
