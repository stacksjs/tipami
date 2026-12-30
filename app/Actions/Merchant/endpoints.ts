import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import type { SurplusPickupOperation } from '../../Validators/SurplusPickupOperation'
import { publishTrackingChange } from '../Order/tracking-stream'
import { advanceOrder, boardFor } from './board'
import { businessesFor, canActOnBusiness } from '../Account/access'
import { t } from '../Locale/translate'
import { searchClaimableBusinesses, submitClaim, submitNewBusinessAndClaim, verifyClaimEmail } from '../Claim/claims'
import { advanceReservation, restaurantReservations } from '../Dine/merchant-reservations'
import { advanceWaitlistEntry, businessWaitlist, setWaitlistEnabled } from '../Dine/waitlist'
import { configureLoyaltyProgram } from '../Loyalty/rewards'
import { removeBusinessPhoto, uploadBusinessPhoto, uploadedBusinessPhotos } from '../Media/photos'
import { businessSurplusReservations, collectSurplusPickup, createSurplusBag, redeemSurplusReservation, verifySurplusPickup } from '../Business/surplus'
import { parseBusinessFeatures, saveBusinessFeatureSettings } from '../Config/marketplace'
import { submitPartnerInquiry } from './inquiries'
import { kitchenStatusFor, kitchenTicketForOrder, merchantAnalytics, saveKitchenPrinter, setKitchenBusyMode } from './kitchen-ops'
import { applyMenuImport, previewMenuImport } from './menu-import'
import { inviteReferredRestaurant, merchantReferralSummary } from './referrals'
import { saveBusinessStory } from './story'
import { merchantKitchenThread, sendMerchantKitchenMessage } from '../Order/merchant-messages'
import { proposeSubstitution, substituteChoices, withdrawSubstitution } from '../Order/substitutions'
import { readJsonBody, readUploadBytes } from '../Request/body'
import { viewerOf } from '../Request/identity'
import { errorReply, privateNoStore, refuse } from '../Request/replies'

/** Which business an order was placed at, for gating the board's actions. */
async function businessSlugForOrder(orderId: number): Promise<string | null> {
  const { db } = await import('@stacksjs/database')

  const order = await db.selectFrom('orders')
    .where('id', '=', Number(orderId))
    .select(['business_id'])
    .executeTakeFirst() as { business_id: number } | undefined

  if (!order)
    return null

  const business = await db.selectFrom('businesses')
    .where('id', '=', Number(order.business_id))
    .select(['slug'])
    .executeTakeFirst() as { slug: string } | undefined

  return business ? String(business.slug) : null
}

/**
 * The merchant's orders board.
 *
 * `GET /api/merchant/{slug}/board`
 *
 * Behind the team that owns the business, which is what the comment here used
 * to say a real deployment would do.
 */
export async function getMerchantBoard(request: any) {
  const slug = String(request?.getParam?.('slug') ?? request?.params?.slug ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)

  const board = await boardFor(slug)

  if (!board)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))

  return Response.json({ data: board }, { headers: privateNoStore })
}

/**
 * Move an order along the kitchen's part of the lifecycle.
 *
 * `POST /api/merchant/orders/{id}/status`
 */
export async function postMerchantOrderStatus(request: any) {
  const orderId = Number(request?.getParam?.('id') ?? request?.params?.id ?? 0)
  const viewer = await viewerOf(request)
  const slug = await businessSlugForOrder(orderId)

  if (!viewer || !slug || !await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await advanceOrder(orderId, String(body?.status ?? ''), viewer.id, undefined, body?.pin)

  if (!result.ok)
    return response.json({ code: result.code, message: result.code === 'tab_closed' ? t('kitchen.cancel_tab_closed') : result.reason }, 422)

  await publishTrackingChange(orderId)
  return response.json({ data: { orderId, status: result.status } })
}

/** `POST /api/businesses/{slug}/claim`, `GET /api/claims/search`, `POST /api/businesses/claim-new`, `GET /api/claims`, `POST /api/claims/{id}/{decision}` */
export async function getClaimsSearch(request: any) {
  const q = String(request?.query?.q ?? '')
  const limit = request?.query?.limit ? Number(request.query.limit) : 10
  const data = await searchClaimableBusinesses(q, limit, { includePartners: request?.query?.include_partners === '1' })
  return response.json({ data })
}

export async function postBusinessesClaimNew(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await submitNewBusinessAndClaim({
    businessName: String(body?.businessName ?? body?.business_name ?? ''),
    businessType: body?.businessType ? String(body.businessType) : undefined,
    cuisine: body?.cuisine ? String(body.cuisine) : undefined,
    address: String(body?.address ?? ''),
    city: String(body?.city ?? ''),
    postalCode: body?.postalCode ? String(body.postalCode) : undefined,
    countryCode: body?.countryCode ? String(body.countryCode) : undefined,
    latitude: body?.latitude !== undefined && body?.latitude !== '' ? Number(body.latitude) : undefined,
    longitude: body?.longitude !== undefined && body?.longitude !== '' ? Number(body.longitude) : undefined,
    claimantName: String(body?.name ?? body?.claimantName ?? ''),
    claimantEmail: String(body?.email ?? body?.claimantEmail ?? ''),
    role: body?.role ? String(body.role) : undefined,
    phone: body?.phone ? String(body.phone) : undefined,
    website: body?.website ? String(body.website) : undefined,
    intent: body?.intent ? String(body.intent) : undefined,
    message: body?.message ? String(body.message) : undefined,
  })
  if (!result.ok)
    return response.json({ message: result.reason, code: result.code }, result.code === 'mail_limit' ? 429 : 422)
  return response.json({
    data: {
      claimId: result.claimId,
      referenceCode: result.referenceCode,
      verificationSent: result.verificationSent,
      intent: result.intent,
      businessName: result.businessName,
    },
  }, 201)
}

export async function postBusinessClaim(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await submitClaim({
    businessSlug: String(request?.getParam?.('slug') ?? ''),
    claimantName: String(body?.name ?? ''),
    claimantEmail: String(body?.email ?? ''),
    message: String(body?.message ?? ''),
    role: body?.role ? String(body.role) : undefined,
    phone: body?.phone ? String(body.phone) : undefined,
    website: body?.website ? String(body.website) : undefined,
    intent: body?.intent ? String(body.intent) : undefined,
  })

  if (!result.ok)
    return response.json({ message: result.reason, code: result.code }, result.code === 'mail_limit' ? 429 : 422)

  return response.json({
    data: {
      claimId: result.claimId,
      referenceCode: result.referenceCode,
      verificationSent: result.verificationSent,
      intent: result.intent,
      businessName: result.businessName,
      businessSlug: result.businessSlug,
    },
  })
}

/** `POST /api/claims/verify`: the claimant opened the link mailed to them. */
export async function postClaimsVerify(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await verifyClaimEmail(String(body?.token ?? ''))
  if (!result.ok)
    return response.json({ message: result.reason, code: result.code }, result.code === 'mail_limit' ? 429 : 422)
  return response.json({ data: { referenceCode: result.referenceCode, businessName: result.businessName } })
}

export async function postMerchantOrderSubstitutions(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const orderId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await proposeSubstitution({
    businessSlug: slug,
    orderId,
    orderItemId: Number(body.orderItemId ?? 0),
    replacementProductId: body.replacementProductId ? Number(body.replacementProductId) : null,
    note: body.note ? String(body.note) : undefined,
  })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.substitution }, 201)
}

/** `GET /api/merchant/{slug}/orders/{id}/substitutions/{item}/choices` */
export async function getMerchantOrderSubstituteChoices(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const choices = await substituteChoices(slug, Number(request?.getParam?.('id') ?? 0), Number(request?.getParam?.('item') ?? 0))
  return choices
    ? response.json({ data: choices })
    : response.json({ message: t('substitutions.order_missing') }, 404)
}

/** `POST /api/merchant/{slug}/orders/{id}/substitutions/{uuid}/withdraw` */
export async function postMerchantOrderSubstitutionWithdraw(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const res = await withdrawSubstitution(slug, Number(request?.getParam?.('id') ?? 0), String(request?.getParam?.('uuid') ?? ''))
  return res.ok ? response.json({ data: { ok: true } }) : response.json({ message: res.reason }, res.status)
}

export async function getMerchantOrderKitchenMessages(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const orderId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const res = await merchantKitchenThread(slug, orderId)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.data })
}

export async function postMerchantOrderKitchenMessages(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const orderId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await sendMerchantKitchenMessage(slug, orderId, body.body, body.key)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.data })
}

export async function getMerchantKitchenStatus(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const status = await kitchenStatusFor(slug)
  if (!status)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))
  return response.json({ data: status })
}

export async function postMerchantBusyMode(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await setKitchenBusyMode(slug, {
    pauseMinutes: body.pauseMinutes !== undefined ? Number(body.pauseMinutes) : undefined,
    pauseRestOfDay: Boolean(body.pauseRestOfDay),
    busyPrepBumpMinutes: body.busyPrepBumpMinutes !== undefined ? Number(body.busyPrepBumpMinutes) : undefined,
  })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.status })
}

export async function postMerchantPrinter(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await saveKitchenPrinter(slug, { host: String(body.host ?? ''), port: body.port ? Number(body.port) : 9100 })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

export async function getMerchantOrderTicket(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const orderId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const res = await kitchenTicketForOrder(slug, orderId)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.ticket })
}

export async function getMerchantAnalytics(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const days = Number(request?.query?.days ?? 30)
  const report = await merchantAnalytics(slug, Number.isFinite(days) ? days : 30)
  if (!report)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))
  return response.json({ data: report })
}

export async function postMerchantMenuImportPreview(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  return response.json({ data: previewMenuImport(String(body.rawText ?? '')) })
}

export async function postMerchantMenuImportApply(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await applyMenuImport(slug, Array.isArray(body.sections) ? body.sections : [])
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

export async function postMerchantPhotos(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const upload = await readUploadBytes(request)
  if (!upload)
    return errorReply(422, 'image_required', t('replies.image_required'))
  const res = await uploadBusinessPhoto(slug, upload.bytes, {
    caption: upload.fields.caption,
    alt: upload.fields.alt,
    productId: upload.fields.productId ? Number(upload.fields.productId) : null,
    isHero: upload.fields.isHero === '1' || upload.fields.isHero === 'true',
  })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.photo }, 201)
}

/** `GET /api/merchant/{slug}/photos`: the pictures this kitchen uploaded itself. */
export async function getMerchantPhotos(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  return Response.json({ data: await uploadedBusinessPhotos(slug) }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function deleteMerchantPhoto(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const res = await removeBusinessPhoto(slug, String(request?.getParam?.('uuid') ?? ''))
  if (!res.ok)
    return errorReply(404, 'not_found', t('replies.not_found'))
  return response.json({ data: res })
}

export async function getMerchantWaitlist(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const res = await businessWaitlist(slug)
  const headers = { 'Cache-Control': 'private, no-store' }
  if (!res.ok)
    return Response.json({ message: res.reason }, { status: res.status, headers })
  return Response.json({ data: res }, { headers })
}

export async function postMerchantWaitlistToggle(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await setWaitlistEnabled(slug, Boolean(body.enabled))
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

export async function postMerchantWaitlistStatus(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const uuid = String(request?.getParam?.('uuid') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await advanceWaitlistEntry(slug, uuid, body.status)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.entry })
}

export async function getMerchantReservations(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const data = await restaurantReservations(slug, new Date(), {
    date: String(request?.query?.date ?? ''),
    after: String(request?.query?.after ?? ''),
  })
  if (!data)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postMerchantReservationStatus(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await advanceReservation(slug, String(request?.getParam?.('uuid') ?? ''), body.status)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.reservation })
}

export async function postMerchantLoyalty(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await configureLoyaltyProgram(slug, {
    targetStamps: Number(body.targetStamps ?? 0),
    rewardCents: Number(body.rewardCents ?? 0),
    rewardPercent: body.rewardPercent !== undefined ? Number(body.rewardPercent) : 0,
    minOrderCents: Number(body.minOrderCents ?? 0),
  })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

export async function postPartnerInquiries(request: any) {
  const body = await readJsonBody(request)
  const res = await submitPartnerInquiry(body)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.inquiry }, 201)
}

export async function postMerchantSurplus(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await createSurplusBag(slug, body)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.bag }, 201)
}

export async function postMerchantSurplusPickup(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!viewer || !await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const opCheck = await validateActionPayload(
    { operation: request?.getParam?.('operation') },
    { operation: 'surplus-pickup-operation' },
  )
  if (!opCheck.valid)
    return surplusPickupFailure(404, 'pickup_not_found')
  const operation = opCheck.validated.operation as SurplusPickupOperation
  const body = await readJsonBody(request)
  const result = operation === 'verify'
    ? await verifySurplusPickup(slug, body.pickupCode)
    : await collectSurplusPickup(slug, Number(body.reservationId), body.pickupCode, viewer.id)
  return result.ok
    ? Response.json({ data: result.pickup }, { headers: privateNoStore })
    : surplusPickupFailure(result.status, result.code)
}

/** The counter's words for a rescue bag pickup that could not be verified or collected. */
const SURPLUS_PICKUP_MESSAGES: Record<string, string> = {
  invalid_pickup_code: 'tipami_features.rescue_invalid_code',
  pickup_not_found: 'tipami_features.rescue_pickup_not_found',
  pickup_expired: 'purchase_history.pickup_expired',
  pickup_code_conflict: 'tipami_features.rescue_code_conflict',
}

function surplusPickupFailure(status: number, code: string) {
  return errorReply(status, code, t(SURPLUS_PICKUP_MESSAGES[code] ?? 'tipami_features.rescue_collection_error'), { headers: privateNoStore })
}

export async function postMerchantStory(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await saveBusinessStory(slug, body)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.story })
}

export async function getMerchantReferrals(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const summary = await merchantReferralSummary(slug)
  if (!summary)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))
  return response.json({ data: summary })
}

export async function postMerchantReferralsInvite(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await inviteReferredRestaurant(slug, {
    referredBusinessName: body.referredBusinessName,
  })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.referral }, 201)
}

export async function getMerchantSurplusReservations(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  return Response.json({ data: await businessSurplusReservations(slug) }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postMerchantSurplusReservationsRedeem(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!viewer || !await canActOnBusiness(viewer, slug, 'business.board'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await redeemSurplusReservation(slug, body.pickupCode, viewer.id)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return Response.json({ data: res.reservation }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getMerchantFeatures(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const biz = await businessesFor(viewer)
  const found = biz.find(b => b.slug === slug)
  if (!found)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))
  const row = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .select(['features_json', 'accepts_waitlist'])
    .executeTakeFirst()
  return response.json({ data: { ...parseBusinessFeatures(row?.features_json), waitlistEnabled: Number(row?.accepts_waitlist) === 1 } })
}

export async function postMerchantFeatures(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)
  const body = await readJsonBody(request)
  const res = await saveBusinessFeatureSettings(slug, body)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.features })
}
