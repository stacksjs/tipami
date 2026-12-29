import { response } from '@stacksjs/router'
import { businessRefBySlug } from '../Business/search'
import { canActOnBusiness } from '../Account/access'
import { pendingRatePath } from './order-rating'
import { hasReviewed, respondToReview, reviewsFor, statsFor, submitReview, voteOnReview } from './write'
import { uploadReviewPhoto } from '../Media/photos'
import { flagReview } from './moderation'
import { readJsonBody, readUploadBytes } from '../Request/body'
import { signedInUserId, viewerOf, visitorOf } from '../Request/identity'
import { t } from '../Locale/translate'
import { errorReply, refuse, refuseSupportViewWrite } from '../Request/replies'

/**
 * `GET /api/businesses/{slug}/reviews?page=&sort=&q=`
 *
 * One page of reviews (`reviews`, and `pagination` as the canonical simple
 * paginator without its rows), the rating chart, and what this reader may do.
 */
export async function getBusinessReviews(request: any) {
  const place = await businessRefBySlug(String(request?.getParam?.('slug') ?? ''))

  if (!place)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))

  const businessId = place.id
  const userId = await signedInUserId(request)
  const query: Record<string, string | undefined> = request?.query ?? {}
  const visitor = visitorOf(request)

  const [page, stats, wroteOne] = await Promise.all([
    reviewsFor(businessId, visitor, userId, {
      page: query.page ?? null,
      sort: query.sort ?? null,
      query: query.q ?? null,
    }),
    statsFor(businessId),
    hasReviewed(businessId, visitor, userId),
  ])
  const { data: reviews, ...pagination } = page

  // Only the invented partners can be reviewed. The client asks rather than
  // assumes, so the composer is never rendered where it would be refused.
  const canReview = place.isPartner
  // Somebody with a delivered order here rates that order, which is the same
  // review with its proof attached, in place of composing a bare one.
  const ratePath = canReview ? await pendingRatePath(businessId, { visitorToken: visitor, userId }) : null

  return Response.json({ data: { reviews, pagination, stats, canReview, ratePath, wroteOne } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

/**
 * `POST /api/businesses/{slug}/reviews`
 *
 * Published at once only with a delivered or completed order from here behind
 * it; otherwise held for a moderator (`held: true`). A browser token is free
 * to mint, so writing is also paced per address.
 */
export async function postBusinessReviews(request: any) {
  const blocked = refuseSupportViewWrite(request)
  if (blocked)
    return blocked
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await submitReview({
    businessSlug: String(request?.getParam?.('slug') ?? ''),
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    authorName: String(body?.authorName ?? 'Guest'),
    rating: Number(body?.rating ?? 0),
    title: String(body?.title ?? ''),
    body: String(body?.body ?? ''),
    dishes: String(body?.dishes ?? ''),
    visitedAt: body?.visitedAt ? String(body.visitedAt) : undefined,
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { reviewId: result.reviewId, verified: result.verified, held: result.held === true } })
}

/** `POST /api/reviews/{id}/helpful` */
export async function postReviewHelpful(request: any) {
  const result = await voteOnReview(Number(request?.getParam?.('id') ?? 0), visitorOf(request), true, await signedInUserId(request))

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { voted: result.voted, helpfulCount: result.helpfulCount } })
}

/** `POST /api/reviews/{id}/respond` */
export async function postReviewRespond(request: any) {
  const viewer = await viewerOf(request)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const slug = String(body?.businessSlug ?? '')

  // A public reply speaks for the business, so it is the owner's or a manager's, not staff's.
  if (!viewer || !await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await respondToReview(
    Number(request?.getParam?.('id') ?? 0),
    slug,
    String(body?.text ?? ''),
    viewer,
  )

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { ok: true } })
}

export async function postReviewPhotos(request: any) {
  const reviewId = Number(request?.getParam?.('id') ?? 0)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const upload = await readUploadBytes(request)
  if (!upload)
    return errorReply(422, 'image_required', t('replies.image_required'))
  const res = await uploadReviewPhoto(reviewId, buyer, upload.bytes, {
    alt: upload.fields.alt,
    productId: upload.fields.productId ? Number(upload.fields.productId) : null,
  })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.photo }, 201)
}

export async function postReviewFlag(request: any) {
  const reviewId = Number(request?.getParam?.('id') ?? 0)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const res = await flagReview(reviewId, buyer, { reason: body.reason, details: body.details })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res }, 201)
}
