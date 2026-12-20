import type { RequestInstance } from '@stacksjs/types'
import { response, route } from '@stacksjs/router'
import type { Viewer } from '../app/Actions/Account/access'
import { businessesFor, can, canActOnBusiness, teamRoleCan } from '../app/Actions/Account/access'
import { demoOnly, mayActOn } from '../app/Actions/Account/demo-scope'
import { detectVisitorLocation, locationCookieHeader, searchLocations } from '../app/Actions/Business/locations'
import { buildCustomRegion, LOCATION_COOKIE, REGIONS, regionBySlug, resolveVisitorRegion } from '../app/Actions/Business/regions'
import { buyerReservations, cancelTableReservation, createTableReservation, hydrateCartStores, mostBookedDineOut, reservationSlotsFor } from '../app/Actions/Dine/reservations'
import { submitMenuPhotoReward } from '../app/Actions/Media/dish-photo-rewards'
import { quickRateOrder } from '../app/Actions/Review/order-rating'
import { courierConnectStatus, startCourierConnectOnboarding } from '../app/Actions/Courier/connect'
import { courierStripeTransferTotals } from '../app/Actions/Courier/transfer'
import { isOfferDeviceId, offerDevicePlatform, registerCourierOfferDevice, revokeCourierOfferDevice, revokeOfferDeviceById } from '../app/Actions/Courier/offer-notifications'
import { publicFarmPlans } from '../app/Actions/Csa/membership'
import { advanceWaitlistEntry, businessWaitlist, joinWaitlist, publicWaitlistStatus, setWaitlistEnabled } from '../app/Actions/Dine/waitlist'
import { activateMembershipPass, cancelMembershipPass, confirmMembershipCheckout } from '../app/Actions/Loyalty/membership-pass'
import { buyerLoyaltyOverview, configureLoyaltyProgram, getOrCreateReferralCode, redeemLoyaltyCard, redeemReferralCode, referralOverview, sendReferralVerification } from '../app/Actions/Loyalty/rewards'
import { linkBundleAddOnOrder } from '../app/Actions/Order/bundle'
import { currentLocale, t } from '../app/Actions/Locale/translate'
import { renderListOgCard, renderPersonOgCard, renderPlaceOgCard } from '../app/Actions/Media/og-card'
import { readMediaPhoto, uploadBusinessPhoto, uploadReviewPhoto } from '../app/Actions/Media/photos'
import { activeSurplusBags, businessSurplusReservations, collectSurplusPickup, createSurplusBag, redeemSurplusReservation, reserveSurplusBag, verifySurplusPickup } from '../app/Actions/Business/surplus'
import { getMarketplaceConfig, parseBusinessFeatures, saveBusinessFeatureSettings, saveMarketplaceConfigOverride } from '../app/Actions/Config/marketplace'
import { submitPartnerInquiry } from '../app/Actions/Merchant/inquiries'
import { kitchenStatusFor, kitchenTicketForOrder, merchantAnalytics, saveKitchenPrinter, setKitchenBusyMode } from '../app/Actions/Merchant/kitchen-ops'
import { applyMenuImport, previewMenuImport } from '../app/Actions/Merchant/menu-import'
import { inviteReferredRestaurant, merchantReferralSummary } from '../app/Actions/Merchant/referrals'
import { saveBusinessStory } from '../app/Actions/Merchant/story'
import { courierOfferPushConfigured, registerPushDevice, unregisterPushDevice } from '../app/Actions/Notify/dispatch'
import { sandboxKeys } from '../app/Actions/Payment/sandbox'
import { placePaidGroupOrder } from '../app/Actions/Order/place'
import { enableGroupSplitPay, groupSplitSummary, markGroupSharePaid, myGroupCheckout, nativeGroupCard, prepareGroupCard } from '../app/Actions/Order/group-split'
import { recheckOrderIssueRefund } from '../app/Actions/Order/issue-refund'
import { decideAdminOrderIssue, listOrderIssues, openAdminOrderIssues, reportOrderIssue } from '../app/Actions/Order/issues'
import { buyerKitchenThread, merchantKitchenThread, sendBuyerKitchenMessage, sendMerchantKitchenMessage } from '../app/Actions/Order/merchant-messages'
import { buildReorderCart, recentReorderShortcuts } from '../app/Actions/Order/reorder'
import { proposeSubstitution, respondToSubstitution } from '../app/Actions/Order/substitutions'
import { readSupportRefundSettlement, resolveSupportRefundSettlement } from '../app/Actions/Order/support-refund-settlement'
import { prepareNativePaymentSheet } from '../app/Actions/Payment/native-wallet'
import { decideHeldReview, decideReviewFlag, flagReview, heldReviews, pendingReviewFlags } from '../app/Actions/Review/moderation'
import { addBusinessToList, cloneCuratedList, createCuratedList, deleteCuratedList, followedTasterRecommendations, followTaster, publicCuratedList, publicListsFeaturingBusiness, removeBusinessFromList, unfollowTaster, updateCuratedList, userCuratedLists } from '../app/Actions/Social/lists'
import { recentActivity } from '../app/Actions/Social/activity'
import { createPlaceCheckin, placeCheckinsFor } from '../app/Actions/Social/checkins'
import { answerQuestion, answersFor, askQuestion, placeIdBySlug, questionsFor, withdraw } from '../app/Actions/Social/community'
import { featuredCuratedLists, featuredTasters, followedProofForBusinesses, searchHubData, trendingDishes } from '../app/Actions/Social/discovery'
import { markSocialNotificationsRead, socialNotificationsFor } from '../app/Actions/Social/notifications'
import { ensureProfile, profileByHandle, publicProfile, updateProfile } from '../app/Actions/Social/profile'
import { globalTypeahead } from '../app/Actions/Social/typeahead'
import { parseTileCoords, readVectorTile, tileResponse } from '../app/Actions/Tiles/serve'
import { customerForBuyer } from '../app/Actions/Visitor/identity'

export interface RouteHelpers {
  visitorOf: (request: any) => string
  signedInUserId: (request: Pick<Request, 'headers'>) => Promise<number | null>
  viewerOf: (request: any) => Promise<Viewer | null>
  refuse: (viewer: Viewer | null) => Response
  isThisCourier: (viewer: Viewer | null, courierId: number) => Promise<boolean>
}

async function readJsonBody(request: any): Promise<Record<string, any>> {
  if (typeof request?.all === 'function')
    return (await request.all()) ?? {}
  if (typeof request?.json === 'function')
    return (await request.json().catch(() => ({}))) ?? {}
  return request?.body ?? {}
}

async function readUploadBytes(request: RequestInstance): Promise<{ bytes: Uint8Array, fields: Record<string, string> } | null> {
  const contentType = request.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('multipart/form-data')) {
    const file = request.file('photo') ?? request.file('file')
    if (!file)
      return null
    const fields: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(request.formBody ?? {})) {
      const field = Array.isArray(value) ? value.at(-1) : value
      if (typeof field === 'string')
        fields[key] = field
    }
    return { bytes: new Uint8Array(await file.arrayBuffer()), fields }
  }
  if (typeof request?.arrayBuffer === 'function') {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.length > 0)
      return { bytes: buf, fields: {} }
  }
  return null
}

export function registerPlatformExtensionRoutes(helpers: RouteHelpers): void {
  const { visitorOf, signedInUserId, viewerOf, refuse, isThisCourier } = helpers

  /** The public demo operator reached for something that is not the demo's (see Account/demo-scope.ts). */
  function demoRefusal() {
    return Response.json({ message: t('demo_scope.refused'), code: 'demo_scope' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } })
  }

  // ── Push notification device registration ──
  route.post('/push/register', async (request: any) => {
    const body = await readJsonBody(request)
    const viewer = await viewerOf(request)
    const rawBusinessId: unknown = body.businessId
    if (rawBusinessId != null && typeof rawBusinessId !== 'number' && (typeof rawBusinessId !== 'string' || !/^\d+$/.test(rawBusinessId)))
      return response.json({ message: 'Invalid business ID.' }, 422)
    const businessId = rawBusinessId == null ? null : Number(rawBusinessId)
    if (businessId !== null) {
      if (!Number.isSafeInteger(businessId) || businessId < 1)
        return response.json({ message: 'Invalid business ID.' }, 422)
      if (!can(viewer, 'business.board') || !(await businessesFor(viewer)).some(business => business.id === businessId && teamRoleCan(business.role, 'business.board')))
        return refuse(viewer)
    }
    const userId = viewer?.id ?? null
    const visitor = visitorOf(request)
    const customerId = await customerForBuyer(visitor, userId)
    const res = await registerPushDevice({
      userId,
      customerId,
      businessId,
      platform: body.platform === 'android' || body.platform === 'web' ? body.platform : 'ios',
      token: String(body.token ?? ''),
      locale: body.locale ? String(body.locale) : 'en',
    })
    if (!res.ok)
      return response.json({ message: res.reason }, 422)
    return response.json({ data: { ok: true } })
  }).rateLimit(20, 'minute')

  route.post('/push/unregister', async (request: any) => {
    const body = await readJsonBody(request)
    const viewer = await viewerOf(request)
    const userId = viewer?.id ?? null
    const visitor = visitorOf(request)
    const customerId = await customerForBuyer(visitor, userId)
    const res = await unregisterPushDevice({
      userId,
      customerId,
      platform: body.platform === 'android' || body.platform === 'web' ? body.platform : 'ios',
      token: String(body.token ?? ''),
    })
    if (!res.ok)
      return response.json({ message: res.reason }, 422)
    return response.json({ data: { ok: true } })
  }).rateLimit(20, 'minute')

  route.get('/courier/{id}/offer-notifications', async (request: any) => {
    const courierId = Number(request.getParam('id'))
    const viewer = await viewerOf(request)
    if (!viewer || !await isThisCourier(viewer, courierId))
      return refuse(viewer)

    return Response.json({ data: { configured: await courierOfferPushConfigured() } }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  route.post('/courier/{id}/offer-notifications', async (request: any) => {
    const courierId = Number(request.getParam('id'))
    const viewer = await viewerOf(request)
    if (!viewer || !await isThisCourier(viewer, courierId))
      return refuse(viewer)

    const { deviceId, token, locale, platform: requested } = await readJsonBody(request)
    const platform = offerDevicePlatform(requested)
    if (!platform || !isOfferDeviceId(deviceId) || typeof token !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_:-]{15,511}$/.test(token))
      return response.json({ message: 'Invalid courier notification device.' }, 422)
    const language = locale === 'de' || locale === 'nl' ? locale : 'en'
    const registered = await registerCourierOfferDevice({ userId: viewer.id, courierId, deviceId: deviceId.toLowerCase() }, token, language, platform)
    return registered ? response.json({ data: { ok: true } }) : response.json({ message: 'Device registration is unavailable.' }, 409)
  })

  route.post('/courier/{id}/offer-notifications/unsubscribe', async (request: any) => {
    const courierId = Number(request.getParam('id'))
    const viewer = await viewerOf(request)
    if (!viewer || !await isThisCourier(viewer, courierId))
      return refuse(viewer)

    const { deviceId, platform: requested } = await readJsonBody(request)
    const platform = offerDevicePlatform(requested)
    if (!platform || !isOfferDeviceId(deviceId))
      return response.json({ message: 'Invalid courier notification device.' }, 422)
    const revoked = await revokeCourierOfferDevice({ userId: viewer.id, courierId, deviceId: deviceId.toLowerCase() }, platform)
    return revoked ? response.json({ data: { ok: true } }) : response.json({ message: 'Device registration is unavailable.' }, 409)
  })

  // A phone turns off the offer alerts it was left with after an offline
  // sign-out: the random device ID is its proof (revokeOfferDeviceById).
  route.post('/offer-devices/{deviceId}/revoke', async (request: any) => {
    const deviceId = String(request.getParam('deviceId') ?? '')
    if (!isOfferDeviceId(deviceId))
      return response.json({ message: 'Invalid courier notification device.' }, 422)
    await revokeOfferDeviceById(deviceId.toLowerCase())
    return response.json({ data: { ok: true } })
  }).rateLimit(20, 'minute')

  // ── Courier Stripe Connect onboarding ──
  route.get('/courier/{id}/connect', async (request: any) => {
    const courierId = Number(request?.getParam?.('id') ?? 0)
    const viewer = await viewerOf(request)
    const ownAccount = await isThisCourier(viewer, courierId)
    if (!viewer || !(ownAccount || can(viewer, 'couriers.manage')))
      return refuse(viewer)
    // Operations reads any courier's payout account; the public demo operator only a seeded courier's.
    if (!ownAccount && !await mayActOn(viewer, { courier: courierId }))
      return demoRefusal()
    const status = await courierConnectStatus(courierId)
    const transfers = await courierStripeTransferTotals(courierId)
    return Response.json({ data: { ...status, transfers } }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  route.post('/courier/{id}/connect', async (request: any) => {
    const courierId = Number(request?.getParam?.('id') ?? 0)
    const viewer = await viewerOf(request)
    if (!viewer || !await isThisCourier(viewer, courierId))
      return refuse(viewer)
    const { resume } = await readJsonBody(request)
    const res = await startCourierConnectOnboarding(courierId, viewer.id, undefined, { resume: resume === true })
    const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }
    return res.ok ? Response.json({ data: res }, { headers }) : Response.json({ message: res.reason }, { status: 422, headers })
  })

  // ── 1-Tap Reorder & Native PaymentSheet ──
  route.get('/orders/reorder-shortcuts', async (request: any) => {
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    return response.json({ data: await recentReorderShortcuts(buyer) })
  })

  route.post('/orders/{id}/reorder', async (request: any) => {
    const orderId = Number(request?.getParam?.('id') ?? 0)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await buildReorderCart(orderId, buyer)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  })

  route.post('/orders/{id}/native-sheet', async (request: any) => {
    const orderId = Number(request?.getParam?.('id') ?? 0)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await prepareNativePaymentSheet(orderId, buyer)
    const headers = { 'Cache-Control': 'private, no-store' }
    if (!res.ok)
      return Response.json({ message: res.reason }, { status: res.status, headers })
    return Response.json({ data: res.sheet }, { headers })
  })

  // ── Self-Serve Partial Refunds & Issue Resolution ──
  route.get('/orders/{token}/issues', async (request: any) => {
    const token = String(request?.getParam?.('token') ?? '')
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await listOrderIssues(token, buyer)
    const headers = { 'Cache-Control': 'private, no-store' }
    if (!res.ok)
      return Response.json({ message: res.reason }, { status: res.status, headers })
    return Response.json({
      data: res.issues,
      canReport: res.canReport,
      reportableItems: res.reportableItems,
      reorderOrderId: res.reorderOrderId,
    }, { headers })
  })

  route.post('/orders/{token}/issues', async (request: any) => {
    const token = String(request?.getParam?.('token') ?? '')
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await reportOrderIssue(token, buyer, {
      category: body.category,
      affectedItems: Array.isArray(body.affectedItems) ? body.affectedItems : undefined,
      description: body.description ? String(body.description) : undefined,
      photoUuid: body.photoUuid ? String(body.photoUuid) : null,
      preferCredit: Boolean(body.preferCredit),
    })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.issue }, 201)
  })

  route.get('/admin/issues', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'payments.review'))
      return refuse(viewer)
    const query = new URL(request.url).searchParams
    const order = query.get('orderId')
    const orderId = order === null ? null : Number(order)
    const headers = { 'Cache-Control': 'private, no-store' }
    if (orderId !== null && (!/^[0-9]+$/.test(order ?? '') || !Number.isSafeInteger(orderId) || orderId < 1))
      return Response.json({ message: 'Enter a valid order number.' }, { status: 422, headers })

    // A real buyer's claim names them and their order: the public demo operator sees the demo's own.
    const issues = await openAdminOrderIssues(query.get('includeResolved') === '1', orderId ?? undefined)
    return Response.json({ data: await demoOnly(viewer, issues, issue => ({ issue: issue.id })) }, { headers })
  })

  route.get('/admin/issues/{id}/settlement', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'payments.review'))
      return refuse(viewer)
    const id = Number(request.getParam('id'))
    if (!await mayActOn(viewer, { issue: id }))
      return demoRefusal()
    const data = Number.isSafeInteger(id) && id > 0 ? await readSupportRefundSettlement(id) : null
    return Response.json(data ? { data } : { data: null }, {
      status: data ? 200 : 404,
      headers: { 'Cache-Control': 'private, no-store' },
    })
  })

  route.post('/admin/issues/{id}/settlement/resolve', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'payments.review'))
      return refuse(viewer)
    const id = Number(request?.getParam?.('id') ?? 0)
    if (!await mayActOn(viewer, { issue: id, money: true }))
      return demoRefusal()
    const body = await readJsonBody(request)
    const res = await resolveSupportRefundSettlement(id, viewer.id, {
      method: body.method,
      expectedAmountCents: body.expectedAmountCents,
      reference: body.reference,
      note: body.note,
    })
    const headers = { 'Cache-Control': 'private, no-store' }
    if (!res.ok)
      return Response.json({ message: res.reason, code: res.code }, { status: res.status, headers })
    return Response.json({ data: res.reimbursement }, { status: 200, headers })
  })

  route.post('/admin/issues/{id}/decide', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'payments.review'))
      return refuse(viewer)
    const issueId = Number(request?.getParam?.('id') ?? 0)
    if (!await mayActOn(viewer, { issue: issueId, money: true }))
      return demoRefusal()
    const body = await readJsonBody(request)
    const res = await decideAdminOrderIssue(issueId, body.decision)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status ?? 422)
    return response.json({ data: res.issue })
  })

  route.post('/admin/issues/{id}/recheck', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'payments.review'))
      return refuse(viewer)
    const id = Number(request?.getParam?.('id') ?? 0)
    if (!await mayActOn(viewer, { issue: id, money: true }))
      return demoRefusal()
    if (!Number.isSafeInteger(id) || id < 1 || !await recheckOrderIssueRefund(id))
      return response.json({ message: 'There is no refund to recheck.' }, 409)
    return Response.json({ data: { ok: true } }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
  })

  // ── Kitchen Out-of-Stock Substitutions & Buyer-Kitchen Chat ──
  route.post('/merchant/{slug}/orders/{id}/substitutions', async (request: any) => {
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
  })

  route.post('/orders/{token}/substitutions/{uuid}/respond', async (request: any) => {
    const token = String(request?.getParam?.('token') ?? '')
    const uuid = String(request?.getParam?.('uuid') ?? '')
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await respondToSubstitution(token, buyer, uuid, Boolean(body.accept))
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  })

  route.get('/orders/{token}/kitchen-messages', async (request: any) => {
    const token = String(request?.getParam?.('token') ?? '')
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await buyerKitchenThread(token, buyer)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.data })
  })

  route.post('/orders/{token}/kitchen-messages', async (request: any) => {
    const token = String(request?.getParam?.('token') ?? '')
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await sendBuyerKitchenMessage(token, buyer, body.body)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.data })
  })

  route.get('/merchant/{slug}/orders/{id}/kitchen-messages', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const orderId = Number(request?.getParam?.('id') ?? 0)
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    const res = await merchantKitchenThread(slug, orderId)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.data })
  })

  route.post('/merchant/{slug}/orders/{id}/kitchen-messages', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const orderId = Number(request?.getParam?.('id') ?? 0)
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const res = await sendMerchantKitchenMessage(slug, orderId, body.body)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.data })
  })

  // ── Kitchen Busy Mode, Thermal Printer, Analytics, Menu Import ──
  route.get('/merchant/{slug}/kitchen-status', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    const status = await kitchenStatusFor(slug)
    if (!status)
      return response.json({ message: 'Business not found.' }, 404)
    return response.json({ data: status })
  })

  route.post('/merchant/{slug}/busy-mode', async (request: any) => {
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
  })

  route.post('/merchant/{slug}/printer', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const res = await saveKitchenPrinter(slug, { host: String(body.host ?? ''), port: body.port ? Number(body.port) : 9100 })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  })

  route.get('/merchant/{slug}/orders/{id}/ticket', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const orderId = Number(request?.getParam?.('id') ?? 0)
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    const res = await kitchenTicketForOrder(slug, orderId)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.ticket })
  })

  route.get('/merchant/{slug}/analytics', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const days = Number(request?.query?.days ?? 30)
    const report = await merchantAnalytics(slug, Number.isFinite(days) ? days : 30)
    if (!report)
      return response.json({ message: 'Business not found.' }, 404)
    return response.json({ data: report })
  })

  route.post('/merchant/{slug}/menu/import-preview', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    return response.json({ data: previewMenuImport(String(body.rawText ?? '')) })
  })

  route.post('/merchant/{slug}/menu/import-apply', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const res = await applyMenuImport(slug, Array.isArray(body.sections) ? body.sections : [])
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  })

  // ── Real Merchant & Review Photo Uploads + Serving ──
  route.post('/merchant/{slug}/photos', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const upload = await readUploadBytes(request)
    if (!upload)
      return response.json({ message: 'Attach an image file.' }, 422)
    const res = await uploadBusinessPhoto(slug, upload.bytes, {
      caption: upload.fields.caption,
      alt: upload.fields.alt,
      productId: upload.fields.productId ? Number(upload.fields.productId) : null,
      isHero: upload.fields.isHero === '1' || upload.fields.isHero === 'true',
    })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.photo }, 201)
  })

  route.post('/reviews/{id}/photos', async (request: any) => {
    const reviewId = Number(request?.getParam?.('id') ?? 0)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const upload = await readUploadBytes(request)
    if (!upload)
      return response.json({ message: 'Attach an image file.' }, 422)
    const res = await uploadReviewPhoto(reviewId, buyer, upload.bytes, {
      alt: upload.fields.alt,
      productId: upload.fields.productId ? Number(upload.fields.productId) : null,
    })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.photo }, 201)
  })

  route.get('/media/{kind}/{uuid}', async (request: any) => {
    const kind = String(request?.getParam?.('kind') ?? '')
    const uuid = String(request?.getParam?.('uuid') ?? '')
    if (kind !== 'businesses' && kind !== 'reviews')
      return response.json({ message: 'Not found.' }, 404)
    const photo = await readMediaPhoto(kind, uuid)
    if (!photo.ok)
      return response.json({ message: 'Not found.' }, 404)
    return new Response(Buffer.from(photo.bytes), {
      status: 200,
      headers: {
        'Content-Type': photo.mime,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  })

  // ── Review Moderation ──
  route.post('/reviews/{id}/flag', async (request: any) => {
    const reviewId = Number(request?.getParam?.('id') ?? 0)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await flagReview(reviewId, buyer, { reason: body.reason, details: body.details })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res }, 201)
  }).rateLimit(20, 'hour')

  route.get('/admin/review-flags', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'listings.curate'))
      return refuse(viewer)
    // A real review carries its author's words about a real place: the public demo operator moderates the demo's own.
    const flags = await demoOnly(viewer, await pendingReviewFlags(), flag => ({ business: flag.businessId }))
    return Response.json({ data: flags }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  route.post('/admin/review-flags/{id}/decide', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'listings.curate'))
      return refuse(viewer)
    const flagId = Number(request?.getParam?.('id') ?? 0)
    const body = await readJsonBody(request)
    if (!Number.isSafeInteger(flagId) || flagId < 1 || (body.decision !== 'hide_review' && body.decision !== 'dismiss'))
      return response.json({ message: 'Choose a valid review report and decision.' }, 422)
    if (!await mayActOn(viewer, { flag: flagId }))
      return demoRefusal()
    const res = await decideReviewFlag(flagId, body.decision)
    if (!res.ok)
      return response.json({ message: res.reason }, 422)
    return response.json({ data: res })
  })

  // Reviews written without an order that proves the visit, waiting to be published or rejected.
  route.get('/admin/review-holds', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'listings.curate'))
      return refuse(viewer)
    const held = await demoOnly(viewer, await heldReviews(), review => ({ business: review.businessId }))
    return Response.json({ data: held }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  route.post('/admin/review-holds/{id}/decide', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'listings.curate'))
      return refuse(viewer)
    const reviewId = Number(request?.getParam?.('id') ?? 0)
    const body = await readJsonBody(request)
    if (!Number.isSafeInteger(reviewId) || reviewId < 1 || (body.decision !== 'publish' && body.decision !== 'reject'))
      return response.json({ message: 'Choose a held review and a decision.' }, 422)
    if (!await mayActOn(viewer, { review: reviewId }))
      return demoRefusal()
    const res = await decideHeldReview(reviewId, body.decision)
    if (!res.ok)
      return response.json({ message: res.reason }, 422)
    return response.json({ data: res })
  })

  // ── Local Taster Social Graph & Curated Food Lists ──
  route.post('/tasters/{id}/follow', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const targetId = Number(request?.getParam?.('id') ?? 0)
    const res = await followTaster(userId, targetId)
    if (!res.ok)
      return response.json({ message: res.reason }, 422)
    return response.json({ data: res })
  })

  route.delete('/tasters/{id}/follow', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const targetId = Number(request?.getParam?.('id') ?? 0)
    return response.json({ data: await unfollowTaster(userId, targetId) })
  })

  route.get('/tasters/feed', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    return response.json({ data: await followedTasterRecommendations(userId) })
  })

  route.get('/lists/mine', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    return Response.json({ data: await userCuratedLists(userId) }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  route.post('/lists', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const body = await readJsonBody(request)
    const res = await createCuratedList(userId, {
      title: String(body.title ?? ''),
      description: body.description ? String(body.description) : undefined,
      city: body.city ? String(body.city) : undefined,
      isPublic: body.isPublic !== false,
    })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.list }, 201)
  })

  route.get('/lists/{slug}', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const userId = await signedInUserId(request)
    const list = await publicCuratedList(slug, userId)
    const headers = { 'Cache-Control': 'private, no-store' }
    return list
      ? Response.json({ data: list }, { headers })
      : Response.json({ message: 'List not found.' }, { status: 404, headers })
  })

  route.post('/lists/{slug}/items', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const slug = String(request?.getParam?.('slug') ?? '')
    const body = await readJsonBody(request)
    const res = await addBusinessToList(userId, slug, String(body.businessSlug ?? ''), {
      note: body.note ? String(body.note) : undefined,
      recommendedDish: body.recommendedDish ? String(body.recommendedDish) : undefined,
    })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.list })
  })

  route.delete('/lists/{slug}/items/{businessSlug}', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const slug = String(request?.getParam?.('slug') ?? '')
    const businessSlug = String(request?.getParam?.('businessSlug') ?? '')
    const res = await removeBusinessFromList(userId, slug, businessSlug)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.list })
  })

  route.patch('/lists/{slug}', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const slug = String(request?.getParam?.('slug') ?? '')
    const body = await readJsonBody(request)
    const res = await updateCuratedList(userId, slug, {
      title: body.title === undefined ? undefined : String(body.title),
      description: body.description === undefined ? undefined : String(body.description),
      city: body.city === undefined ? undefined : String(body.city),
      isPublic: body.isPublic === undefined ? undefined : Boolean(body.isPublic),
    })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.list })
  })

  route.delete('/lists/{slug}', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const slug = String(request?.getParam?.('slug') ?? '')
    const res = await deleteCuratedList(userId, slug)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: { deleted: true } })
  })

  route.post('/lists/{slug}/clone', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const slug = String(request?.getParam?.('slug') ?? '')
    const res = await cloneCuratedList(userId, slug)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.list }, 201)
  })

  // ── Activity, social discovery, notifications, check-ins, typeahead, and dynamic OG cards ──

  /** `GET /api/og/place/{slug}.jpg`, `/api/og/list/{slug}.jpg`, `/api/og/person/{handle}.jpg` */
  const ogHeaders = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=600, stale-while-revalidate=3600' }

  route.get('/og/place/{slug}', async (request: any) => {
    const raw = String(request?.getParam?.('slug') ?? '').replace(/\.jpg$/i, '')
    const bytes = raw ? await renderPlaceOgCard(raw) : null
    if (!bytes)
      return response.json({ message: 'Not found.' }, 404)
    return new Response(Buffer.from(bytes), { status: 200, headers: ogHeaders })
  }).rateLimit(30, 'minute')

  route.get('/og/list/{slug}', async (request: any) => {
    const raw = String(request?.getParam?.('slug') ?? '').replace(/\.jpg$/i, '')
    const bytes = raw ? await renderListOgCard(raw) : null
    if (!bytes)
      return response.json({ message: 'Not found.' }, 404)
    return new Response(Buffer.from(bytes), { status: 200, headers: ogHeaders })
  }).rateLimit(30, 'minute')

  route.get('/og/person/{handle}', async (request: any) => {
    const raw = String(request?.getParam?.('handle') ?? '').replace(/\.jpg$/i, '')
    const bytes = raw ? await renderPersonOgCard(raw) : null
    if (!bytes)
      return response.json({ message: 'Not found.' }, 404)
    return new Response(Buffer.from(bytes), { status: 200, headers: ogHeaders })
  }).rateLimit(30, 'minute')

  /** `GET /api/search/typeahead?q=&market=&region=`: instant header search across places, dishes, lists, and tasters. */
  route.get('/search/typeahead', async (request: any) => {
    const q = request?.query?.q ? String(request.query.q) : ''
    const explicitMarket = request?.query?.market ? String(request.query.market) : ''
    const regionParam = request?.query?.region ? String(request.query.region) : ''
    const market = explicitMarket || (regionParam ? regionBySlug(regionParam)?.market : undefined)
    return Response.json(
      { data: await globalTypeahead(q, { market }) },
      { headers: { 'Cache-Control': 'public, max-age=30, stale-while-revalidate=60' } },
    )
  })

  /** `GET /api/social/proof?slugs=a,b,c`: followed tasters who loved each place. */
  route.get('/social/proof', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ data: {} })
    const rawSlugs = request?.query?.slugs ? String(request.query.slugs).split(',').map((s: string) => s.trim()).filter(Boolean) : undefined
    return response.json({ data: await followedProofForBusinesses(userId, rawSlugs) })
  })

  /** `GET /api/social/trending-dishes?market=&limit=`: top trending dishes across local partner menus. */
  route.get('/social/trending-dishes', async (request: any) => {
    return Response.json({
      data: await trendingDishes({
        market: request?.query?.market ? String(request.query.market) : undefined,
        limit: Number(request?.query?.limit ?? 6),
      }),
    }, { headers: { 'Cache-Control': 'public, max-age=30, stale-while-revalidate=60' } })
  })

  /** `GET /api/social/notifications` & `POST /api/social/notifications/read`: derived social inbox. */
  route.get('/social/notifications', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ data: { items: [], unreadCount: 0, lastReadAt: null } })
    return response.json({ data: await socialNotificationsFor(userId, Number(request?.query?.limit ?? 20)) })
  })

  route.post('/social/notifications/read', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    return response.json({ data: await markSocialNotificationsRead(userId) })
  })

  /** `GET` / `POST /api/businesses/{slug}/checkins`: lightweight 1-tap "Ate here" check-ins. */
  route.get('/businesses/{slug}/checkins', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    return response.json({ data: await placeCheckinsFor(slug, Number(request?.query?.limit ?? 10)) })
  })

  route.post('/businesses/{slug}/checkins', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const slug = String(request?.getParam?.('slug') ?? '')
    const body = await readJsonBody(request)
    const res = await createPlaceCheckin(userId, slug, {
      dishName: body.dishName ? String(body.dishName) : undefined,
      note: body.note ? String(body.note) : undefined,
    })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.checkin }, 201)
  })

  /** `GET /api/activity?region=&market=&type=&scope=&offset=&limit=`: what people have been doing, newest first. */
  route.get('/activity', async (request: any) => {
    const region = regionBySlug(request?.query?.region)
    const viewerUserId = await signedInUserId(request)
    const scope = request?.query?.scope ? String(request.query.scope) : ''
    if (scope === 'following' && !viewerUserId) {
      return response.json({
        data: { items: [], nextOffset: null, requiresSignIn: true },
      })
    }
    return response.json({
      data: await recentActivity({
        region,
        market: request?.query?.market ? String(request.query.market) : undefined,
        type: request?.query?.type ? String(request.query.type) : undefined,
        followingUserId: scope === 'following' && viewerUserId ? viewerUserId : undefined,
        viewerUserId,
        viewerVisitorToken: visitorOf(request) || undefined,
        offset: Number(request?.query?.offset ?? 0),
        limit: Number(request?.query?.limit ?? 10),
      }),
    })
  })

  /** `GET /api/social/people?region=&market=&q=&limit=`: active public local tasters to discover and follow. */
  route.get('/social/people', async (request: any) => {
    const region = regionBySlug(request?.query?.region)
    const viewerUserId = await signedInUserId(request)
    return response.json({
      data: await featuredTasters({
        region,
        market: request?.query?.market ? String(request.query.market) : undefined,
        query: request?.query?.q ? String(request.query.q) : undefined,
        viewerUserId,
        limit: Number(request?.query?.limit ?? 8),
      }),
    })
  })

  /** `GET /api/social/lists?region=&market=&limit=`: featured public neighborhood food lists. */
  route.get('/social/lists', async (request: any) => {
    const region = regionBySlug(request?.query?.region)
    return response.json({
      data: await featuredCuratedLists({
        region,
        market: request?.query?.market ? String(request.query.market) : undefined,
        limit: Number(request?.query?.limit ?? 6),
      }),
    })
  })

  /** `GET /api/profile`: the signed-in person's own profile, made on first use. */
  route.get('/profile', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const profile = await ensureProfile(userId)
    if (!profile)
      return response.json({ message: 'Sign in first.' }, 401)
    return response.json({ data: await publicProfile(profile.handle, userId) })
  })

  /** `POST /api/profile`: the line about you, your city, and who may see what. */
  route.post('/profile', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const body = await readJsonBody(request)
    const saved = await updateProfile(userId, {
      bio: body.bio,
      city: body.city,
      isPublic: body.isPublic,
      showsSaved: body.showsSaved,
      dietaryTags: body.dietaryTags,
      allergenExclusions: body.allergenExclusions,
      favoriteCuisines: body.favoriteCuisines,
    })
    if (!saved.ok)
      return response.json({ message: saved.reason }, 422)
    return response.json({ data: await publicProfile(saved.profile.handle, userId) })
  })

  /** `GET /api/people/{handle}`: a profile and the first page of its timeline. A closed one is a 404, like a missing one. */
  route.get('/people/{handle}', async (request: any) => {
    const handle = String(request?.getParam?.('handle') ?? '')
    const viewerId = await signedInUserId(request)
    const profile = await publicProfile(handle, viewerId)
    if (!profile)
      return response.json({ message: 'Nobody here by that name.' }, 404)
    const owner = await profileByHandle(handle)
    const timeline = await recentActivity({
      authorUserId: owner!.userId,
      viewerUserId: viewerId,
      viewerVisitorToken: visitorOf(request) || undefined,
      offset: Number(request?.query?.offset ?? 0),
      limit: Number(request?.query?.limit ?? 10),
    })
    return response.json({ data: { profile, timeline } })
  })

  /** `POST` and `DELETE /api/people/{handle}/follow`. */
  async function followByHandle(request: any, follow: boolean) {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const target = await profileByHandle(String(request?.getParam?.('handle') ?? ''))
    if (!target || (!target.isPublic && target.userId !== userId))
      return response.json({ message: 'Nobody here by that name.' }, 404)
    if (!follow)
      return response.json({ data: await unfollowTaster(userId, target.userId) })
    const result = await followTaster(userId, target.userId)
    if (!result.ok)
      return response.json({ message: result.reason }, 422)
    return response.json({ data: result })
  }

  route.post('/people/{handle}/follow', (request: any) => followByHandle(request, true))
  route.delete('/people/{handle}/follow', (request: any) => followByHandle(request, false))

  // ── Ask the community ──

  const communityHeaders = { 'Cache-Control': 'private, no-store' }

  /** `GET /api/businesses/{slug}/questions?offset=&limit=`: questions about a place, each with its first answers. Public. */
  route.get('/businesses/{slug}/questions', async (request: any) => {
    const placeId = await placeIdBySlug(String(request?.getParam?.('slug') ?? ''))
    if (!placeId)
      return response.json({ message: 'That place is not listed.' }, 404)
    return Response.json({
      data: await questionsFor(placeId, {
        viewerUserId: await signedInUserId(request),
        offset: Number(request?.query?.offset ?? 0),
        limit: Number(request?.query?.limit ?? 5),
      }),
    }, { headers: communityHeaders })
  })

  /** `POST /api/businesses/{slug}/questions` `{ body }`. */
  route.post('/businesses/{slug}/questions', async (request: any) => {
    const body = await readJsonBody(request)
    const result = await askQuestion(await signedInUserId(request), String(request?.getParam?.('slug') ?? ''), body.body)
    if (!result.ok)
      return response.json({ message: result.reason }, result.status)
    return response.json({ data: { id: result.id } }, 201)
  })

  /** `GET /api/questions/{id}/answers?offset=&limit=`: answers to one question. */
  route.get('/questions/{id}/answers', async (request: any) => {
    const questionId = Number(request?.getParam?.('id') ?? 0)
    const viewerUserId = await signedInUserId(request)
    const data = await answersFor(questionId, viewerUserId, {
      offset: Number(request?.query?.offset ?? 0),
      limit: Number(request?.query?.limit ?? 100),
    })
    return Response.json({ data }, { headers: communityHeaders })
  })

  /** `POST /api/questions/{id}/answers` `{ body }`. */
  route.post('/questions/{id}/answers', async (request: any) => {
    const body = await readJsonBody(request)
    const result = await answerQuestion(await signedInUserId(request), Number(request?.getParam?.('id') ?? 0), body.body)
    if (!result.ok)
      return response.json({ message: result.reason }, result.status)
    return response.json({ data: { id: result.id, fromBusiness: result.fromBusiness } }, 201)
  })

  /** `POST /api/questions/{id}/withdraw` and `POST /api/answers/{id}/withdraw`: the author takes their own down. */
  route.post('/questions/{id}/withdraw', async (request: any) => {
    const result = await withdraw(await signedInUserId(request), 'question', Number(request?.getParam?.('id') ?? 0))
    return result.ok ? response.json({ data: result }) : response.json({ message: 'Not yours to take down.' }, 404)
  })
  route.post('/answers/{id}/withdraw', async (request: any) => {
    const result = await withdraw(await signedInUserId(request), 'answer', Number(request?.getParam?.('id') ?? 0))
    return result.ok ? response.json({ data: result }) : response.json({ message: 'Not yours to take down.' }, 404)
  })

  // ── Live Dine-In Waitlist ──
  route.get('/businesses/{slug}/waitlist', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const status = await publicWaitlistStatus(slug)
    const headers = { 'Cache-Control': 'no-store' }
    if (!status)
      return Response.json({ message: 'Business not found.' }, { status: 404, headers })
    return Response.json({ data: status }, { headers })
  })

  route.post('/businesses/{slug}/waitlist', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await joinWaitlist(slug, buyer, {
      guestName: String(body.guestName ?? ''),
      partySize: Number(body.partySize ?? 2),
      contactPhone: body.contactPhone ? String(body.contactPhone) : undefined,
    })
    if (!res.ok)
      return response.json({ message: res.reason, code: res.code }, res.status)
    return response.json({ data: res.entry }, 201)
  }).rateLimit(10, 'hour')

  route.get('/merchant/{slug}/waitlist', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    const res = await businessWaitlist(slug)
    const headers = { 'Cache-Control': 'private, no-store' }
    if (!res.ok)
      return Response.json({ message: res.reason }, { status: res.status, headers })
    return Response.json({ data: res }, { headers })
  })

  route.post('/merchant/{slug}/waitlist/toggle', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const res = await setWaitlistEnabled(slug, Boolean(body.enabled))
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  })

  route.post('/merchant/{slug}/waitlist/{uuid}/status', async (request: any) => {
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
  })

  // ── Split-Pay Group Delivery ──
  route.post('/groups/{code}/split', async (request: any) => {
    const code = String(request?.getParam?.('code') ?? '')
    const host = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await enableGroupSplitPay(code, host, body)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.summary })
  })

  route.get('/groups/{code}/split', async (request: any) => {
    const code = String(request?.getParam?.('code') ?? '')
    const host = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const summary = await groupSplitSummary(code, host)
    const headers = { 'Cache-Control': 'private, no-store' }
    return summary
      ? Response.json({ data: summary }, { headers })
      : Response.json({ message: 'Group order not found.' }, { status: 404, headers })
  })

  route.get('/groups/{code}/split/mine', async (request: any) => {
    const code = String(request?.getParam?.('code') ?? '')
    const viewer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const result = await myGroupCheckout(code, viewer)
    const headers = { 'Cache-Control': 'private, no-store' }
    return result.ok
      ? Response.json({ data: result.data }, { headers })
      : Response.json({ message: result.reason }, { status: result.status, headers })
  })

  route.post('/groups/{code}/split/{uuid}/native', async (request: any) => {
    const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const { status, ...result } = await nativeGroupCard(String(request.getParam('code')), String(request.getParam('uuid')), actor)
    return Response.json(result, { status, headers: { 'Cache-Control': 'private, no-store' } })
  }).rateLimit(20, 'minute')

  route.post('/groups/{code}/split/{uuid}/card', async (request: any) => {
    const code = String(request.getParam('code'))
    const uuid = String(request.getParam('uuid'))
    const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const headers = { 'Cache-Control': 'private, no-store' }
    const card = await prepareGroupCard(code, uuid, actor, undefined, body?.cancel === true ? 'cancel' : body?.verify === true ? 'verify' : 'resume')
    if (!card.ok)
      return Response.json({ message: card.reason }, { status: card.status, headers })
    if (card.state !== 'ready' || body?.verify === true)
      return Response.json({ data: { configured: false, paid: card.state === 'paid', processing: card.state === 'processing', canceled: card.state === 'canceled' } }, { headers })
    const keys = sandboxKeys()
    if ('reason' in keys)
      return Response.json({ message: keys.reason }, { status: 503, headers })
    return Response.json({ data: { configured: true, publishableKey: keys.publishable, clientSecret: card.clientSecret } }, { headers })
  }).rateLimit(20, 'minute')

  route.post('/groups/{code}/split/place', async (request: any) => {
    const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const result = await placePaidGroupOrder(String(request.getParam('code')), actor)
    const headers = { 'Cache-Control': 'private, no-store' }
    return result.ok
      ? Response.json({ data: { trackingToken: result.trackingToken } }, { headers })
      : Response.json({ message: result.reason }, { status: 409, headers })
  }).rateLimit(10, 'minute')

  route.post('/groups/{code}/split/{uuid}/paid', async (request: any) => {
    const code = String(request?.getParam?.('code') ?? '')
    const uuid = String(request?.getParam?.('uuid') ?? '')
    const body = await readJsonBody(request)
    const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await markGroupSharePaid(code, uuid, body.paymentIntentId ? String(body.paymentIntentId) : undefined, actor)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return Response.json({ data: { paid: true } }, { headers: { 'Cache-Control': 'private, no-store' } })
  }).rateLimit(20, 'minute')

  // ── Loyalty Punch Cards, Store Credit Wallet, Co-op Pass, Referrals, Bundles ──
  route.post('/merchant/{slug}/loyalty', async (request: any) => {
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
  })

  route.get('/loyalty', async (request: any) => {
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const currency = String(request?.query?.currency ?? 'usd')
    return response.json({ data: await buyerLoyaltyOverview(buyer, currency) })
  })

  route.post('/loyalty/{slug}/redeem', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await redeemLoyaltyCard(slug, buyer)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  })

  route.post('/membership/activate', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const cfg = await getMarketplaceConfig()
    if (!cfg.features.membershipPass)
      return response.json({ message: t('membership_pass.disabled') }, 403)
    const body = await readJsonBody(request)
    // Coming back from Stripe Checkout confirms the session Tipami opened for
    // this account; otherwise the buyer is sent to pay for one.
    const res = body.checkoutSessionId
      ? await confirmMembershipCheckout(userId, String(body.checkoutSessionId))
      : await activateMembershipPass(userId, {
          currency: String(body.currency ?? 'usd'),
          returnPath: body.returnPath ? String(body.returnPath) : undefined,
          locale: currentLocale(),
        })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  }).rateLimit(10, 'minute')

  route.post('/membership/cancel', async (request: any) => {
    const userId = await signedInUserId(request)
    if (!userId)
      return response.json({ message: 'Sign in first.' }, 401)
    const res = await cancelMembershipPass(userId)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  }).rateLimit(10, 'minute')

  const referralHeaders = { 'Cache-Control': 'private, no-store' }

  route.get('/referrals', async (request: any) => {
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    return Response.json({ data: await referralOverview(buyer) }, { headers: referralHeaders })
  })

  async function referralCode(request: any, currency: string, sendVerification: boolean) {
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await getOrCreateReferralCode(buyer, currency)
    if (res.ok)
      return Response.json({ data: res }, { headers: referralHeaders })
    // Asking for a code is when an unverified account learns it needs to be
    // verified, so that is when the link goes out (at most once a minute).
    if (res.code === 'email_unverified' && sendVerification && buyer.userId) {
      const sent = await sendReferralVerification(buyer.userId)
      return Response.json({ message: sent ? t('referrals.verification_sent') : res.reason, code: res.code }, { status: res.status, headers: referralHeaders })
    }
    return Response.json({ message: res.reason, code: res.code }, { status: res.status, headers: referralHeaders })
  }

  route.get('/referrals/code', (request: any) => referralCode(request, String(request?.query?.currency ?? 'usd'), false))
  route.post('/referrals/code', async (request: any) => {
    const body = await readJsonBody(request)
    return referralCode(request, String(body.currency ?? 'usd'), true)
  }).rateLimit(10, 'minute')

  route.post('/referrals/redeem', async (request: any) => {
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await redeemReferralCode(String(body.code ?? ''), buyer, Number(body.orderId ?? 0))
    return res.ok
      ? Response.json({ data: res }, { headers: referralHeaders })
      : Response.json({ message: res.reason }, { status: res.status, headers: referralHeaders })
  }).rateLimit(15, 'minute')

  route.post('/orders/{id}/bundle', async (request: any) => {
    const parentOrderId = Number(request?.getParam?.('id') ?? 0)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await linkBundleAddOnOrder(parentOrderId, Number(body.addOnOrderId ?? 0), buyer)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res })
  })

  // ── Public Farm Boxes, Place Curated Lists, and Partner Onboarding Inquiries ──
  route.get('/businesses/{slug}/lists', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    return response.json({
      data: await publicListsFeaturingBusiness(slug, Number(request?.query?.limit ?? 6)),
    })
  })

  route.get('/csa/plans', async (request: any) => {
    return response.json({
      data: await publicFarmPlans({
        market: request?.query?.market ? String(request.query.market) : undefined,
        limit: Number(request?.query?.limit ?? 12),
      }),
    })
  })

  route.post('/partner/inquiries', async (request: any) => {
    const body = await readJsonBody(request)
    const res = await submitPartnerInquiry(body)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.inquiry }, 201)
  }).rateLimit(5, 'minute')

  // ── Surplus Rescue Bags (Too Good To Go / Retter-Tüten) ──
  route.get('/surplus', async (request: any) => {
    return response.json({
      data: await activeSurplusBags({
        market: request?.query?.market ? String(request.query.market) : undefined,
        limit: Number(request?.query?.limit ?? 12),
      }),
    })
  })

  route.get('/businesses/{slug}/surplus', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    return response.json({
      data: await activeSurplusBags({
        businessSlug: slug,
        limit: Number(request?.query?.limit ?? 10),
        includeSoldOut: request?.query?.all === '1',
      }),
    })
  })

  route.post('/surplus/{id}/reserve', async (request: any) => {
    const bagId = Number(request?.getParam?.('id') ?? 0)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const body = await readJsonBody(request)
    const res = await reserveSurplusBag(bagId, buyer, Number(body.quantity ?? 1), body.attemptKey)
    if (!res.ok)
      return response.json({ message: res.reason, code: res.code }, res.status)
    const { replayed, ...data } = res
    return Response.json({ data }, { status: replayed ? 200 : 201, headers: { 'Cache-Control': 'private, no-store' } })
  }).rateLimit(20, 'minute')

  route.post('/merchant/{slug}/surplus', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const res = await createSurplusBag(slug, body)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.bag }, 201)
  })

  route.post('/merchant/{slug}/surplus/pickups/{operation}', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!viewer || !await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    const operation = request?.getParam?.('operation')
    if (operation !== 'verify' && operation !== 'collect')
      return response.json({ code: 'pickup_not_found' }, 404)
    const body = await readJsonBody(request)
    const result = operation === 'verify'
      ? await verifySurplusPickup(slug, body.pickupCode)
      : await collectSurplusPickup(slug, Number(body.reservationId), body.pickupCode, viewer.id)
    return Response.json(result.ok ? { data: result.pickup } : { code: result.code }, {
      status: result.ok ? 200 : result.status,
      headers: { 'Cache-Control': 'private, no-store' },
    })
  })

  // ── Restaurant Story & Team Profile ──
  route.post('/merchant/{slug}/story', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const res = await saveBusinessStory(slug, body)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.story })
  })

  // ── Restaurant-to-Restaurant Referral Program ──
  route.get('/merchant/{slug}/referrals', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const summary = await merchantReferralSummary(slug)
    if (!summary)
      return response.json({ message: 'Business not found.' }, 404)
    return response.json({ data: summary })
  })

  route.post('/merchant/{slug}/referrals/invite', async (request: any) => {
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
  }).rateLimit(15, 'minute')

  // ── Rescue Bag Merchant QR / Pickup Code Redemption ──
  route.get('/merchant/{slug}/surplus/reservations', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    return Response.json({ data: await businessSurplusReservations(slug) }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  route.post('/merchant/{slug}/surplus/reservations/redeem', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!viewer || !await canActOnBusiness(viewer, slug, 'business.board'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const res = await redeemSurplusReservation(slug, body.pickupCode, viewer.id)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return Response.json({ data: res.reservation }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  // ── Marketplace Configuration & Per-Business Feature Toggles ──
  route.get('/config/marketplace', async () => {
    return response.json({ data: await getMarketplaceConfig() })
  })

  route.post('/admin/marketplace-config', async (request: any) => {
    const viewer = await viewerOf(request)
    if (!viewer || !can(viewer, 'markets.manage'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const updated = await saveMarketplaceConfigOverride(body)
    return response.json({ data: updated })
  })

  route.get('/merchant/{slug}/features', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const biz = await businessesFor(viewer)
    const found = biz.find(b => b.slug === slug)
    if (!found)
      return response.json({ message: 'Business not found.' }, 404)
    const { db } = await import('@stacksjs/database/runtime')
    const rows = await db.unsafe('SELECT features_json FROM businesses WHERE slug = ? LIMIT 1', [slug]).execute() as unknown as Array<{ features_json?: string }>
    return response.json({ data: parseBusinessFeatures(rows[0]?.features_json) })
  })

  route.post('/merchant/{slug}/features', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const viewer = await viewerOf(request)
    if (!await canActOnBusiness(viewer, slug, 'business.manage'))
      return refuse(viewer)
    const body = await readJsonBody(request)
    const res = await saveBusinessFeatureSettings(slug, body)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return response.json({ data: res.features })
  })

  // ── Dine-out Table Reservations & Dining Metadata ──
  route.get('/businesses/{slug}/reservations', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const query = new URL(request.url).searchParams
    const date = query.get('date') ?? undefined
    const partySize = query.get('partySize') ? Number(query.get('partySize')) : undefined
    const data = await reservationSlotsFor(slug, { date, partySize })
    if (!data)
      return response.json({ message: 'Business not found.' }, 404)
    return Response.json({ data }, { headers: { 'Cache-Control': 'no-store' } })
  })

  route.post('/businesses/{slug}/reservations', async (request: any) => {
    const slug = String(request?.getParam?.('slug') ?? '')
    const body = await readJsonBody(request)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await createTableReservation(slug, buyer, {
      guestName: String(body.guestName ?? ''),
      partySize: Number(body.partySize ?? 2),
      date: String(body.date ?? ''),
      time: String(body.time ?? ''),
      guestPhone: body.guestPhone ? String(body.guestPhone) : undefined,
      notes: body.notes ? String(body.notes) : undefined,
    })
    if (!res.ok)
      return response.json({ message: res.reason, code: res.code }, res.status)
    return Response.json({ data: res.reservation }, { status: 201, headers: { 'Cache-Control': 'private, no-store' } })
  }).rateLimit(10, 'hour')

  route.get('/reservations/mine', async (request: any) => {
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    return Response.json({ data: await buyerReservations(buyer) }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  route.delete('/reservations/{id}', async (request: any) => {
    const id = Number(request?.getParam?.('id') ?? 0)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await cancelTableReservation(id, buyer)
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return Response.json({ data: { ok: true, id: res.id } }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  function resolveRequestRegion(request: any, query: URLSearchParams) {
    const cookieHeader = request?.headers?.get?.('cookie') ?? ''
    const cookieMatch = cookieHeader.match(new RegExp(`(?:^|;\\s*)${LOCATION_COOKIE}=([^;]+)`))
    return resolveVisitorRegion({
      query: {
        region: query.get('region') ?? undefined,
        lat: query.get('lat') ?? undefined,
        lng: query.get('lng') ?? undefined,
        city: query.get('city') ?? undefined,
        country: query.get('country') ?? undefined,
        radius: query.get('radius') ?? undefined,
      },
      cookie: cookieMatch?.[1] ?? null,
      headers: request?.headers,
    })
  }

  // ── Dine-out Most Booked Discovery ──
  route.get('/discover/dine-out', async (request: any) => {
    const query = new URL(request.url).searchParams
    const region = resolveRequestRegion(request, query)
    const cuisine = query.get('cuisine') ?? undefined
    const sortParam = query.get('sort')
    const sort = sortParam === 'rating' || sortParam === 'distance' ? sortParam : 'booked'
    const limit = query.get('limit') ? Number(query.get('limit')) : 12
    const places = await mostBookedDineOut({ region, cuisine, sort, limit })
    return Response.json({ data: places, region: region.slug }, { headers: { 'Cache-Control': 'public, max-age=30' } })
  })

  // ── Rich Search Hub (Order Again, Dishes You'll Love, Top Categories) ──
  route.get('/discover/search-hub', async (request: any) => {
    const query = new URL(request.url).searchParams
    const region = resolveRequestRegion(request, query)
    const data = await searchHubData({
      region,
      visitorToken: visitorOf(request),
      userId: await signedInUserId(request),
    })
    return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  // ── Multi-Store Cart Store Hydration ──
  route.get('/carts/hydrate', async (request: any) => {
    const query = new URL(request.url).searchParams
    const raw = String(query.get('slugs') ?? '')
    const slugs = raw.split(',').map(s => s.trim()).filter(Boolean)
    return Response.json({ data: await hydrateCartStores(slugs) }, { headers: { 'Cache-Control': 'no-store' } })
  })

  // ── Inline Quick 5-Star Order Rating ──
  route.post('/orders/{id}/quick-rate', async (request: any) => {
    const orderId = Number(request?.getParam?.('id') ?? 0)
    const body = await readJsonBody(request)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await quickRateOrder(orderId, buyer, Number(body.stars))
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return Response.json({ data: res }, { headers: { 'Cache-Control': 'private, no-store' } })
  })

  // ── Menu Dish Photo Cashback Reward Submission ──
  route.post('/menu-photos/submit', async (request: any) => {
    const body = await readJsonBody(request)
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    const res = await submitMenuPhotoReward(buyer, {
      businessSlug: String(body.businessSlug ?? ''),
      productId: Number(body.productId ?? 0),
      orderId: body.orderId ? Number(body.orderId) : null,
      photoUrl: body.photoUrl ? String(body.photoUrl) : '',
      caption: body.caption ? String(body.caption) : '',
    })
    if (!res.ok)
      return response.json({ message: res.reason }, res.status)
    return Response.json({ data: res.submission }, { status: 201, headers: { 'Cache-Control': 'private, no-store' } })
  })

  // ── Self-hosted Vector Tiles (z0-z13 static + cached z14 buildings/POIs) ──
  route.get('/tiles/{z}/{x}/{y}', async (request: any) => {
    const coords = parseTileCoords(request?.getParam?.('z'), request?.getParam?.('x'), request?.getParam?.('y'))
    if (!coords)
      return new Response(null, { status: 400 })
    const tile = await readVectorTile(coords)
    return tileResponse(tile, request?.headers)
  }).rateLimit(300, 'minute')

  /**
   * `GET /api/regions` - the featured regions the apps offer as chips, with
   * what a phone needs to browse one. The apps keep the last answer for when
   * they are offline (resources/functions/native-regions.ts), so a new
   * region reaches them without a release.
   */
  route.get('/regions', () => Response.json({
    data: {
      regions: REGIONS.map(region => ({
        slug: region.slug,
        name: region.name,
        market: region.market,
        currency: region.currency,
        locale: region.locale,
        countryCode: region.countryCode,
        latitude: region.latitude,
        longitude: region.longitude,
        radiusMeters: region.radiusMeters,
      })),
    },
  }, { headers: { 'Cache-Control': 'public, max-age=3600' } })).rateLimit(60, 'minute')

  // ── Global City & Country Location Discovery, Detection, and Persistence ──
  route.get('/locations/search', async (request: any) => {
    const query = new URL(request.url).searchParams
    const q = query.get('q') ?? ''
    const limit = query.get('limit') ? Number(query.get('limit')) : 10
    const allowRemote = query.get('offline') !== '1'
    const items = await searchLocations(q, { limit, allowRemote })
    return Response.json({ data: items }, { headers: { 'Cache-Control': 'public, max-age=60' } })
  }).rateLimit(60, 'minute')

  route.get('/locations/detect', async (request: any) => {
    const url = new URL(request.url)
    const latRaw = url.searchParams.get('lat')
    const lngRaw = url.searchParams.get('lng')
    const lat = latRaw !== null && latRaw !== '' ? Number(latRaw) : undefined
    const lng = lngRaw !== null && lngRaw !== '' ? Number(lngRaw) : undefined
    const notNullIsland = !(lat === 0 && lng === 0)
    const validLat = notNullIsland && lat !== undefined && Number.isFinite(lat) && lat >= -90 && lat <= 90 ? lat : undefined
    const validLng = notNullIsland && lng !== undefined && Number.isFinite(lng) && lng >= -180 && lng <= 180 ? lng : undefined
    const cookieHeader = request?.headers?.get?.('cookie') ?? ''
    const cookieMatch = cookieHeader.match(new RegExp(`(?:^|;\\s*)${LOCATION_COOKIE}=([^;]+)`))
    const detected = await detectVisitorLocation({
      latitude: validLat,
      longitude: validLng,
      cookie: cookieMatch?.[1] ?? null,
      headers: request?.headers,
      allowRemote: url.searchParams.get('offline') !== '1',
    })
    return Response.json(
      { data: detected.region, source: detected.source },
      { headers: { 'Cache-Control': 'private, no-store' } },
    )
  }).rateLimit(30, 'minute')

  route.post('/locations/select', async (request: any) => {
    const body = await readJsonBody(request)
    const hasLatInput = typeof body.latitude === 'number' || (typeof body.latitude === 'string' && body.latitude.trim() !== '')
    const hasLngInput = typeof body.longitude === 'number' || (typeof body.longitude === 'string' && body.longitude.trim() !== '')
    const lat = hasLatInput ? Number(body.latitude) : Number.NaN
    const lng = hasLngInput ? Number(body.longitude) : Number.NaN
    const hasValidCoords = Number.isFinite(lat) && Number.isFinite(lng)
      && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
      && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
    const requestedCountry = typeof body.countryCode === 'string' && body.countryCode.trim()
      ? body.countryCode.trim().toUpperCase()
      : undefined
    const slugMatch = body.slug ? regionBySlug(String(body.slug)) : undefined
    // Avoid colliding same-name global cities (e.g. Venice, IT vs Venice, CA) when countryCode/coords disagree.
    let chosen = slugMatch && (!requestedCountry || slugMatch.countryCode.toUpperCase() === requestedCountry) && (!hasValidCoords || (Math.abs(slugMatch.latitude - lat) < 1 && Math.abs(slugMatch.longitude - lng) < 1))
      ? slugMatch
      : undefined
    if (!chosen) {
      if (!hasValidCoords) {
        chosen = resolveVisitorRegion({
          query: { region: typeof body.slug === 'string' ? body.slug : undefined },
          headers: request?.headers,
        })
      }
      else {
        chosen = buildCustomRegion({
          slug: typeof body.slug === 'string' ? body.slug : undefined,
          name: String(body.name ?? 'Nearby'),
          countryCode: requestedCountry,
          countryName: typeof body.countryName === 'string' ? body.countryName : undefined,
          latitude: lat,
          longitude: lng,
          radiusMeters: Math.min(200_000, Math.max(1_000, Number(body.radiusMeters) || 20_000)),
          currency: typeof body.currency === 'string' ? body.currency : undefined,
        })
      }
    }
    return Response.json(
      { data: chosen },
      {
        headers: {
          'Cache-Control': 'private, no-store',
          'Set-Cookie': locationCookieHeader(chosen),
        },
      },
    )
  }).rateLimit(30, 'minute')
}
