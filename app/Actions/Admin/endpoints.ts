import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { invalidateMarketsCache } from '../Business/search'
import { publishTrackingChange, publishTrackingChangeForStop } from '../Order/tracking-stream'
import { courierInvitationLink, courierInvitations, createCourierInvitation, revokeCourierInvitation } from '../Courier/invitations'
import { lockedHandovers, recoverHandover } from '../Delivery/handovers'
import { openDeliveryIssues } from '../Delivery/issues'
import { releaseAssignment } from '../Delivery/release'
import { retryDelivery } from '../Delivery/retry'
import { cancelFailedDelivery, retryDeliveryCancellationPayment } from '../Delivery/cancel'
import { courierCoverage, setCourierMarket } from './courier-coverage'
import { listingCursor, listingDetails, listings, saveListingDetails, setHidden } from './curation'
import { mergeCandidates, mergeListing } from './listing-merge'
import { can } from '../Account/access'
import { confinedToDemo, demoBusinessIds, demoCourierIds, demoListingSlugs, demoOnly, isReservedAddress, mayActOn } from '../Account/demo-scope'
import { currentLocale, t, translateFor } from '../Locale/translate'
import { dashboardLanguages } from '../../../config/dashboard'
import { marketplaceOverview } from './marketplace-overview'
import { missingServerSetup } from './server-setup'
import { runGuards } from './guards'
import { claims, decideClaim } from '../Claim/claims'
import { saveMarketplaceConfigOverride } from '../Config/marketplace'
import { decideHeldReview, decideReviewFlag, heldReviews, pendingReviewFlags } from '../Review/moderation'
import { readJsonBody } from '../Request/body'
import { viewerOf } from '../Request/identity'
import { demoRefusal, errorReply, privateNoStore, refuse } from '../Request/replies'
import type { RouteRequest } from '../Request/route-request'

export async function getClaims(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'claims.read'))
    return refuse(viewer)

  const status = request?.query?.status ? String(request.query.status) : undefined

  const data = await claims(status as 'pending' | 'approved' | 'rejected' | undefined)

  // A real claim carries the claimant's name, address and phone: the public
  // demo operator sees only the demo's own.
  return Response.json({ data: confinedToDemo(viewer) ? data.filter(claim => isReservedAddress(claim.claimantEmail)) : data }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postClaimDecision(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'claims.decide'))
    return refuse(viewer)

  const result = await decideClaim(
    Number(request?.getParam?.('id') ?? 0),
    String(request?.getParam?.('decision') ?? '') as 'approved' | 'rejected',
    viewer,
  )

  if (!result.ok)
    return response.json({ message: result.reason, code: result.code }, result.code === 'demo_scope' || result.code === 'demo_scope_approve' ? 403 : 422)

  return response.json({ data: { ok: true } })
}

export async function getAdminMarketplaceOverview(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'deliveries.read.issues') || !can(viewer, 'payments.review')
    || !can(viewer, 'shares.review_holds') || !can(viewer, 'claims.read') || !can(viewer, 'listings.curate'))
    return refuse(viewer)

  // The public demo operator's badges count what its queues show: the demo's own rows.
  const businesses = await demoBusinessIds(viewer)
  const overview = await marketplaceOverview(businesses ? { businesses, claimant: isReservedAddress } : null)
  return Response.json({ data: overview }, { headers: { 'Cache-Control': 'private, no-store' } })
}

/** Which settings this server still lacks. Not for the public demo operator, who can set none of them. */
export async function getAdminServerSetup(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'guards.read'))
    return refuse(viewer)
  return Response.json({ data: { missing: confinedToDemo(viewer) ? [] : missingServerSetup() } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

/**
 * The operator's own screens.
 *
 * The guard check runs against the database rather than trusting the code that
 * is supposed to enforce it, because a promise nobody can see the state of is
 * one you find out about afterwards.
 */
export async function getAdminGuards(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'guards.read'))
    return refuse(viewer)

  const requestedLocale = new URL(request.url).searchParams.get('locale')
  const locale = dashboardLanguages.find(language => language.code === requestedLocale)?.code ?? currentLocale()
  const report = await runGuards()
  const results = report.results.map(check => ({
    ...check,
    title: translateFor(`guard.${check.key}_name`, locale),
    detail: translateFor(`guard.${check.key}_${check.detailKey}`, locale, check.detailValues),
  }))

  return Response.json({ data: { ...report, results } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getAdminListings(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)

  const requestedCursor = request?.query?.after
  const after = listingCursor(requestedCursor)
  if (requestedCursor !== undefined && !after)
    return response.json({ message: t('marketplace.invalid_listing_cursor') }, 422)

  const missingKitchenAccess = request?.query?.kitchen === 'missing'
  // The public demo operator curates the demo's own listings, never a real place's.
  const page = await listings(String(request?.query?.q ?? ''), after, missingKitchenAccess, demoListingSlugs(viewer))
  return Response.json(page, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getAdminListingDetails(request: RouteRequest<'/admin/listings/{slug}/details'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)
  if (!await mayActOn(viewer, { listing: String(request.getParam('slug') ?? '') }))
    return demoRefusal()

  const data = await listingDetails(String(request.getParam('slug') ?? ''))
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ message: t('listing_editor.missing') }, 404)
}

export async function postAdminListingDetails(request: RouteRequest<'/admin/listings/{slug}/details'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)
  if (!await mayActOn(viewer, { listing: String(request.getParam('slug') ?? '') }))
    return demoRefusal()

  const body = await request.all()
  const result = await saveListingDetails(String(request.getParam('slug') ?? ''), body?.revision, body?.details)
  if ('reason' in result)
    return response.json({ message: t(`listing_editor.${result.reason}`) }, result.reason === 'missing' ? 404 : result.reason === 'conflict' ? 409 : 422)
  return response.json(result)
}

export async function getAdminListingMerge(request: RouteRequest<'/admin/listings/{slug}/merge'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)
  if (!await mayActOn(viewer, { listing: String(request.getParam('slug') ?? '') }))
    return demoRefusal()

  const result = await mergeCandidates(String(request.getParam('slug') ?? ''), String(request.query?.q ?? ''))
  if ('reason' in result)
    return response.json({ message: t(`listing_merge.${result.reason}`) }, result.reason === 'missing' ? 404 : 422)
  const candidates = await demoOnly(viewer, [...result.data.candidates], candidate => ({ listing: candidate.slug }))
  return Response.json({ data: { ...result.data, candidates, canConfirm: can(viewer, 'listings.merge') } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postAdminListingMerge(request: RouteRequest<'/admin/listings/{slug}/merge'>) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'listings.merge'))
    return refuse(viewer)

  const body = await request.all()
  const targetSlug = typeof body?.targetSlug === 'string' && body.targetSlug.length <= 180 ? body.targetSlug : ''
  const result = await mergeListing(String(request.getParam('slug') ?? ''), targetSlug, body?.sourceRevision, body?.targetRevision, viewer.id)
  if ('reason' in result && result.reason) {
    const status = result.reason === 'missing' ? 404 : ['conflict', 'claim'].includes(result.reason) ? 409 : 422
    return response.json({ message: t(`listing_merge.${result.reason}`) }, status)
  }
  return response.json(result)
}

export async function postAdminListingAction(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'listings.curate'))
    return refuse(viewer)

  const action = String(request?.getParam?.('action') ?? '')

  if (!['hide', 'restore'].includes(action))
    return errorReply(422, 'listing_action_invalid', t('replies.listing_action_invalid'))
  if (!await mayActOn(viewer, { listing: String(request?.getParam?.('slug') ?? '') }))
    return demoRefusal()

  const result = await setHidden(String(request?.getParam?.('slug') ?? ''), action === 'hide')

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { ok: true } })
}

export async function getAdminDeliveryIssues(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'deliveries.read.issues'))
    return refuse(viewer)

  // A real delivery names its buyer's kitchen and courier: the public demo operator sees the demo's own.
  return Response.json({
    data: await demoOnly(viewer, await openDeliveryIssues(), issue => ({ stop: issue.stopId })),
    handovers: await demoOnly(viewer, await lockedHandovers(), handover => ({ order: handover.orderId })),
    canRecover: can(viewer, 'deliveries.recover'),
  }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postAdminRestaurantHandoverRecover(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'deliveries.recover'))
    return refuse(viewer)

  const orderId = Number(request?.getParam?.('id'))
  const body = typeof request?.all === 'function' ? await request.all() : request?.body
  if (!Number.isSafeInteger(orderId) || orderId < 1 || !Number.isSafeInteger(body?.round) || body.round < 1 || body.confirmation !== 'buyer_and_restaurant_verified')
    return response.json({ message: t('marketplace.handover_verify') }, 422)

  if (!await recoverHandover(orderId, viewer.id, body.round, body.confirmation))
    return response.json({ message: t('marketplace.handover_changed') }, 409)

  await publishTrackingChange(orderId)
  return response.json({ data: { ok: true } })
}

export async function postAdminDeliveryIssueRetry(request: any) {
  const viewer = await viewerOf(request)

  if (!viewer || !can(viewer, 'deliveries.retry'))
    return refuse(viewer)

  const stopId = Number(request?.getParam?.('stop'))
  if (!Number.isSafeInteger(stopId) || stopId < 1)
    return response.json({ message: t('marketplace.delivery_retry_unavailable') }, 404)
  if (!await mayActOn(viewer, { stop: stopId }))
    return demoRefusal()

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const priorRetryId = body?.priorRetryId
  if (priorRetryId !== undefined && (typeof priorRetryId !== 'number' || !Number.isSafeInteger(priorRetryId) || priorRetryId < 1))
    return response.json({ message: t('marketplace.delivery_retry_unavailable') }, 422)

  const result = await retryDelivery(stopId, viewer.id, body?.confirmation, priorRetryId)
  if (!result.ok) {
    return result.reason === 'confirmation'
      ? response.json({ message: t('marketplace.delivery_retry_confirmation') }, 422)
      : response.json({ message: t('marketplace.delivery_retry_unavailable') }, 409)
  }

  await publishTrackingChangeForStop(stopId)
  return response.json({ data: { retryId: result.retryId } })
}

export async function postAdminDeliveryIssueCancel(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'deliveries.cancel'))
    return refuse(viewer)

  const stopId = Number(request?.getParam?.('stop'))
  if (!Number.isSafeInteger(stopId) || stopId < 1)
    return response.json({ message: t('marketplace.delivery_cancel_unavailable') }, 404)
  if (!await mayActOn(viewer, { stop: stopId, money: true }))
    return demoRefusal()

  const cancellation = await cancelFailedDelivery(stopId, viewer.id)
  if (!cancellation)
    return response.json({ message: t('marketplace.delivery_cancel_unavailable') }, 409)

  await publishTrackingChangeForStop(stopId)
  return response.json({ data: { id: cancellation.id, paymentState: cancellation.payment_state } })
}

export async function postAdminDeliveryIssueRetryRefund(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'deliveries.cancel'))
    return refuse(viewer)

  const stopId = Number(request?.getParam?.('stop'))
  if (!Number.isSafeInteger(stopId) || stopId < 1)
    return response.json({ message: t('marketplace.delivery_cancel_unavailable') }, 404)
  if (!await mayActOn(viewer, { stop: stopId, money: true }))
    return demoRefusal()
  if (!await retryDeliveryCancellationPayment(stopId))
    return response.json({ message: t('marketplace.delivery_cancel_unavailable') }, 409)

  return response.json({ data: { ok: true } })
}

export async function getAdminCourierCoverage(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'couriers.manage'))
    return refuse(viewer)

  // Real couriers are people, and an assignment names a real kitchen: the
  // public demo operator sees the seeded couriers and the demo's own orders.
  const coverage = await courierCoverage(await demoCourierIds(viewer))
  const assignments = await demoOnly(viewer, coverage.assignments, assignment => ({ order: assignment.orderId }))
  return Response.json({
    data: { ...coverage, assignments, canInvite: can(viewer, 'couriers.invite') },
  }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getAdminCourierInvitations(request: RouteRequest<'/admin/courier-invitations'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'couriers.invite'))
    return refuse(viewer)

  return Response.json({ data: await courierInvitations() }, { headers: privateNoStore })
}

export async function postAdminCourierInvitations(request: RouteRequest<'/admin/courier-invitations'>) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'couriers.invite'))
    return refuse(viewer)

  const body = await request.all()
  const result = await createCourierInvitation(body?.email, body?.marketId, viewer.id)
  if (result.reason)
    return Response.json({ message: t(`courier_invitation.${result.reason}`) }, { status: result.reason === 'invalid' ? 422 : 409, headers: privateNoStore })
  return Response.json(result, { status: 201, headers: privateNoStore })
}

export async function getAdminCourierInvitationLink(request: RouteRequest<'/admin/courier-invitations/{id}/link'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'couriers.invite'))
    return refuse(viewer)

  const data = await courierInvitationLink(Number(request.getParam('id')))
  return data
    ? Response.json({ data }, { headers: privateNoStore })
    : Response.json({ message: t('courier_invitation.unavailable') }, { status: 409, headers: privateNoStore })
}

export async function postAdminCourierInvitationRevoke(request: RouteRequest<'/admin/courier-invitations/{id}/revoke'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'couriers.invite'))
    return refuse(viewer)
  if (!await revokeCourierInvitation(Number(request.getParam('id'))))
    return Response.json({ message: t('courier_invitation.unavailable') }, { status: 409, headers: privateNoStore })

  return Response.json({ data: { ok: true } }, { headers: privateNoStore })
}

export async function getAdminMarkets(request: RouteRequest<'/admin/markets'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'markets.read'))
    return refuse(viewer)

  const markets = await db.selectFrom('markets')
    .select(['id', 'name', 'is_active', 'orders_paused'])
    .orderBy('is_active', 'desc').orderBy('name').execute()

  return Response.json({ data: markets.map(market => ({
    id: market.id, name: market.name,
    active: Number(market.is_active) === 1, ordersPaused: Number(market.orders_paused) === 1,
  })), canManage: can(viewer, 'markets.manage') }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postAdminMarketOrders(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'markets.manage'))
    return refuse(viewer)

  const marketId = Number(request?.getParam?.('id') ?? 0)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  if (!Number.isSafeInteger(marketId) || marketId < 1 || typeof body?.paused !== 'boolean')
    return response.json({ message: t('marketplace.market_orders_invalid') }, 422)

  const market = await db.updateTable('markets')
    .set({ orders_paused: body.paused ? 1 : 0, updated_at: new Date().toISOString() })
    .where('id', '=', marketId).where('is_active', '=', 1).returning('id').executeTakeFirst()
  // Discovery shows the pause now, not when its market cache expires.
  if (market)
    invalidateMarketsCache()

  return market
    ? Response.json({ data: { ordersPaused: body.paused } }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ message: t('marketplace.market_orders_unavailable') }, 409)
}

export async function postAdminDeliveryAssignmentRelease(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'deliveries.retry'))
    return refuse(viewer)

  const routeId = Number(request?.getParam?.('id') ?? 0)
  if (!Number.isSafeInteger(routeId) || routeId < 1)
    return response.json({ message: t('marketplace.release_unavailable') }, 404)
  if (!await mayActOn(viewer, { route: routeId }))
    return demoRefusal()

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const released = await releaseAssignment(routeId, viewer.id, body?.reason)
  if (!released.ok) {
    return released.reason === 'reason'
      ? response.json({ message: t('marketplace.release_reason_required') }, 422)
      : response.json({ message: t('marketplace.release_unavailable') }, 409)
  }

  await publishTrackingChange(released.orderId)
  return response.json({ data: { ok: true } })
}

export async function postAdminCourierCoverage(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'couriers.manage'))
    return refuse(viewer)

  const courierId = Number(request?.getParam?.('courier'))
  const marketId = Number(request?.getParam?.('market'))
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  if (!Number.isSafeInteger(courierId) || courierId < 1 || !Number.isSafeInteger(marketId) || marketId < 1
    || typeof body?.enabled !== 'boolean')
    return response.json({ message: t('marketplace.coverage_invalid') }, 422)
  if (!await mayActOn(viewer, { courier: courierId }))
    return demoRefusal()

  if (!await setCourierMarket(courierId, marketId, body.enabled))
    return response.json({ message: t('marketplace.coverage_unavailable') }, 422)

  return response.json({ data: { ok: true } })
}

export async function getAdminReviewFlags(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'listings.curate'))
    return refuse(viewer)
  // A real review carries its author's words about a real place: the public demo operator moderates the demo's own.
  const flags = await demoOnly(viewer, await pendingReviewFlags(), flag => ({ business: flag.businessId }))
  return Response.json({ data: flags }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postAdminReviewFlagDecide(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'listings.curate'))
    return refuse(viewer)
  const flagId = Number(request?.getParam?.('id') ?? 0)
  const body = await readJsonBody(request)
  if (!Number.isSafeInteger(flagId) || flagId < 1 || (body.decision !== 'hide_review' && body.decision !== 'dismiss'))
    return errorReply(422, 'review_report_invalid', t('replies.review_report_invalid'))
  if (!await mayActOn(viewer, { flag: flagId }))
    return demoRefusal()
  const res = await decideReviewFlag(flagId, body.decision)
  if (!res.ok)
    return response.json({ message: res.reason }, 422)
  return response.json({ data: res })
}

// Reviews written without an order that proves the visit, waiting to be published or rejected.
export async function getAdminReviewHolds(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'listings.curate'))
    return refuse(viewer)
  const held = await demoOnly(viewer, await heldReviews(), review => ({ business: review.businessId }))
  return Response.json({ data: held }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postAdminReviewHoldDecide(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'listings.curate'))
    return refuse(viewer)
  const reviewId = Number(request?.getParam?.('id') ?? 0)
  const body = await readJsonBody(request)
  if (!Number.isSafeInteger(reviewId) || reviewId < 1 || (body.decision !== 'publish' && body.decision !== 'reject'))
    return errorReply(422, 'held_review_invalid', t('replies.held_review_invalid'))
  if (!await mayActOn(viewer, { review: reviewId }))
    return demoRefusal()
  const res = await decideHeldReview(reviewId, body.decision)
  if (!res.ok)
    return response.json({ message: res.reason }, 422)
  return response.json({ data: res })
}

export async function postAdminMarketplaceConfig(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'markets.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const updated = await saveMarketplaceConfigOverride(body)
  return response.json({ data: updated })
}
