import { deserializeCursor, toCursorPaginator } from '@stacksjs/pagination'
import { response } from '@stacksjs/router'
import { tipamiQrSvg } from '../../Shared/tipami-qr'
import { normalizePlacementKey } from './placement-attempt'
import { readCheckoutAttempt } from './checkout-attempt'
import type { PlacedOrder } from './place'
import { registerActivityToken } from './activity-push'
import { confirmAdjustment, listAdjustments, nativeAdjustmentGrant, payAdjustment, quoteAdjustment, requestAdjustment } from './adjustments'
import { createOrder, ordersForBuyer, quoteOrder, trackOrder, trackRoadRoute, updateTrackedDelivery } from './api'
import { countPromoMiss, promoGuessesExhausted } from './promo-attempts'
import { surplusReservationsForBuyer } from '../Business/surplus'
import { trackOrderChanges } from './tracking-stream'
import { buyerThread, sendBuyerMessage } from './messages'
import { addBuyerPhoto, readOrderPhoto, removeBuyerPhoto, setGuidePhoto } from './photos'
import { can, courierFor } from '../Account/access'
import { t } from '../Locale/translate'
import { storefrontOrigin } from '../Request/context'
import { signNativePayment } from '../Payment/native-handoff'
import { orderRating, quickRateOrder, rateOrder } from '../Review/order-rating'
import { linkBundleAddOnOrder } from './bundle'
import { listOrderIssues, reportOrderIssue } from './issues'
import { buyerKitchenThread, sendBuyerKitchenMessage } from './merchant-messages'
import { buildReorderCart, recentReorderShortcuts } from './reorder'
import { respondToSubstitution } from './substitutions'
import { prepareNativePaymentSheet } from '../Payment/native-wallet'
import { tabSecretOf } from '../Dine/endpoints'
import { readJsonBody, uploadedPhoto } from '../Request/body'
import { buyerOf, signedInUserId, viewerOf, visitorOf } from '../Request/identity'
import { errorReply, privateNoStore, refuseSupportViewWrite } from '../Request/replies'
import type { RouteRequest } from '../Request/route-request'

/**
 * Place an order.
 *
 * `POST /api/orders`
 *
 * The body names what was chosen; every price is looked up server-side.
 */
export async function postOrders(request: any) {
  const blocked = refuseSupportViewWrite(request)
  if (blocked)
    return blocked
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const visitor = visitorOf(request)
  if (body?.promoCode && await promoGuessesExhausted(request, visitor))
    return promoGuessesRefused()

  // Resolve the buyer from the signed-in session or the guest browser token.
  const result = await createOrder({ ...body, visitorToken: visitor, tabSecret: tabSecretOf(request, Number(body?.tabId)) || String(body?.tabSecret ?? '') }, await signedInUserId(request))

  if (!result.ok && 'promoRejection' in result && result.promoRejection === 'unknown')
    await countPromoMiss(request, visitor)
  if (!result.ok)
    return Response.json({ message: result.reason, code: 'code' in result ? result.code : undefined, ...('promoMinimum' in result ? result.promoMinimum : {}) }, {
      status: 'code' in result && (result.code === 'order_attempt_conflict' || result.code === 'kitchen_paused') ? 409 : 422,
      headers: privateNoStore,
    })

  return orderReceipt(result)
}

/** Too many codes that matched nothing: say so, without looking this one up. */
function promoGuessesRefused(): Response {
  return Response.json({ message: t('checkout.promo_attempts'), code: 'promo_invalid' }, { status: 429, headers: privateNoStore })
}

function orderReceipt({ orderId, trackingToken, fulfilment, scheduledFor, timeZone, pricing, currency, replayed, walletPaymentExpiresAt }: PlacedOrder): Response {
  return Response.json({ data: { orderId, trackingToken, fulfilment, scheduledFor, timeZone, pricing, currency, walletPaymentExpiresAt } }, {
    status: replayed ? 200 : 201,
    headers: privateNoStore,
  })
}

/**
 * A checkout attempt, by the placement key its buyer chose.
 *
 * `GET /api/checkout/attempts/{key}`
 *
 * The one place a client asks where its checkout stands after anything that
 * interrupted it: a lost response, a payment in the system browser, an app
 * restart. See ./checkout-attempt.ts for the states. A key that was never
 * sent and a key that is somebody else's are the same 404.
 */
export async function getCheckoutAttempt(request: any) {
  const key = normalizePlacementKey(request?.getParam?.('key'))
  const attempt = key ? await readCheckoutAttempt(key, { visitorToken: visitorOf(request), userId: await signedInUserId(request) }) : null
  if (!attempt)
    return errorReply(404, 'attempt_not_found', t('checkout.attempt_not_found'), { headers: privateNoStore })
  return Response.json({ data: attempt }, { headers: privateNoStore })
}

/**
 * The receipt of a placed checkout attempt.
 *
 * `GET /api/orders/attempts/{key}`
 *
 * Kept for app builds already installed, which read only the receipt and
 * treat anything else as not placed. Current clients read the attempt itself.
 */
export async function getOrdersAttempt(request: any) {
  const key = normalizePlacementKey(request?.getParam?.('key'))
  const attempt = key ? await readCheckoutAttempt(key, { visitorToken: visitorOf(request), userId: await signedInUserId(request) }) : null
  if (!attempt?.receipt)
    return errorReply(404, 'attempt_not_found', t('checkout.attempt_not_found'), { headers: privateNoStore })
  return Response.json({ data: attempt.receipt }, { headers: privateNoStore })
}

/**
 * Quote an order without placing it.
 *
 * `POST /api/orders/quote`
 *
 * The checkout screen needs the fees before anyone commits, and it must be the
 * same arithmetic that will run on submit, not a second implementation in the
 * browser that drifts from it.
 */
export async function postOrdersQuote(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const visitor = visitorOf(request)
  if (body?.promoCode && await promoGuessesExhausted(request, visitor))
    return promoGuessesRefused()
  const quote = await quoteOrder({ ...body, visitorToken: visitor, tabSecret: tabSecretOf(request, Number(body?.tabId)) || String(body?.tabSecret ?? '') }, await signedInUserId(request))

  if (!quote.ok && 'promoRejection' in quote && quote.promoRejection === 'unknown')
    await countPromoMiss(request, visitor)
  if (!quote.ok)
    return Response.json({ message: quote.reason, code: 'code' in quote ? quote.code : undefined, ...('promoMinimum' in quote ? quote.promoMinimum : {}) }, { status: 422, headers: privateNoStore })

  return Response.json({ data: quote.pricing }, { headers: privateNoStore })
}

/**
 * An order's public status, by tracking token.
 *
 * `GET /api/orders/track/{token}`
 *
 * Keyed on the token rather than the order id so a customer can watch their
 * order without an account, and cannot watch anybody else's by counting.
 */
export async function getOrdersTrack(request: any) {
  const token = String(request?.getParam?.('token') ?? request?.params?.token ?? '')
  const tracked = await trackOrder(token, { visitorToken: visitorOf(request), userId: await signedInUserId(request) })

  if (!tracked)
    return Response.json({ message: t('order_errors.tracking_missing') }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } })

  return Response.json({ data: tracked }, { headers: { 'Cache-Control': 'private, no-store' } })
}

/**
 * `POST /api/orders/track/{token}/delivery` - the buyer corrects what the
 * courier was told: which door, how to hand it over, a number to call.
 */
export async function postOrdersTrackDelivery(request: any) {
  const result = await updateTrackedDelivery(
    String(request.getParam('token') ?? ''),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
}

/**
 * `POST /api/orders/track/{token}/activity` - the iPhone app leaves the push
 * token of the order's Live Activity, so the lock screen keeps up with the
 * order while the app is closed. Sent again whenever Apple replaces it.
 */
export async function postOrdersTrackActivity(request: any) {
  const result = await registerActivityToken(
    String(request.getParam('token') ?? ''),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: { ok: true } }, { headers })
    : Response.json({ message: t(`order_activity.${result.code}`), code: result.code }, { status: result.status, headers })
}

/**
 * Rating an order that has arrived.
 *
 * `GET /api/orders/track/{token}/rating` is what there is to rate, or what was
 * said. `POST` saves the buyer's answers about the courier, the restaurant and
 * each dish, once. Both are the buyer's alone: the tracking code names the
 * order, and the browser or account that placed it has to be the one asking.
 */
export async function getOrdersTrackRating(request: any) {
  const result = await orderRating(String(request.getParam('token') ?? ''), { visitorToken: visitorOf(request), userId: await signedInUserId(request) })
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
}

export async function postOrdersTrackRating(request: any) {
  const result = await rateOrder(
    String(request.getParam('token') ?? ''),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
}

/**
 * The buyer and the courier, writing to each other while it is on its way.
 *
 * `GET` and `POST /api/orders/track/{token}/messages`. The buyer's side: the
 * tracking code says which order, the browser or account that placed it says
 * who. Reading the thread marks the courier's lines as seen.
 */
export async function getOrdersTrackMessages(request: any) {
  const result = await buyerThread(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)))

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

export async function postOrdersTrackMessages(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await sendBuyerMessage(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), body?.body, body?.key)

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

/**
 * Photographs on an order.
 *
 * `POST /api/orders/track/{token}/photos` takes one file in the field `photo`
 * and a `kind`: `instruction` (the buyer shows the courier the door) or `dish`
 * (the buyer's picture of the food, once it has arrived). `DELETE
 * .../photos/{uuid}` takes one of the buyer's own back. See photos.ts for who
 * may add what, and when.
 */
export async function postOrdersTrackPhotos(request: any) {
  const upload = await uploadedPhoto(request)
  const result = await addBuyerPhoto(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), upload.kind, upload.bytes)

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateNoStore })
    : Response.json({ message: result.reason, code: result.code }, { status: result.status, headers: privateNoStore })
}

export async function deleteOrdersTrackPhoto(request: any) {
  const result = await removeBuyerPhoto(
    String(request.getParam('token') ?? ''),
    buyerOf(request, await signedInUserId(request)),
    String(request.getParam('uuid') ?? ''),
  )

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateNoStore })
    : Response.json({ message: result.reason, code: result.code }, { status: result.status, headers: privateNoStore })
}

/** `POST /api/orders/track/{token}/guide-photo` - keep the courier's photograph to show the next courier the spot. */
export async function postOrdersTrackGuidePhoto(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await setGuidePhoto(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), body?.save)

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateNoStore })
    : Response.json({ message: result.reason, code: result.code }, { status: result.status, headers: privateNoStore })
}

/**
 * A photograph's bytes.
 *
 * `GET /api/orders/photos/{uuid}`. Private to the people the photograph is
 * for, and answered the same way for "not yours" and "no such photograph". A
 * dish under a published review is the one kind anybody may fetch and keep.
 */
export async function getOrdersPhoto(request: any) {
  const viewer = await viewerOf(request)
  const courier = await courierFor(viewer)
  const photo = await readOrderPhoto(String(request.getParam('uuid') ?? ''), {
    ...buyerOf(request, viewer?.id ?? null),
    courierId: courier?.id ?? null,
    merchant: can(viewer, 'business.board') ? viewer : null,
    deliveryOrderId: Number(request.query?.delivery),
  })

  if (!photo.ok)
    return Response.json({ message: t('order_errors.photo_missing') }, { status: 404, headers: privateNoStore })

  return new Response(photo.bytes as unknown as BodyInit, {
    headers: {
      'Content-Type': photo.mime,
      'Content-Length': String(photo.bytes.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': photo.public ? 'public, max-age=86400' : 'private, no-store',
    },
  })
}

async function orderChangeBuyer(request: any) {
  return { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
}

export async function getOrdersTrackAdjustments(request: any) {
  const data = await listAdjustments(String(request.getParam('token') ?? ''), await orderChangeBuyer(request))
  return data
    ? Response.json({ data }, { headers: privateNoStore })
    : Response.json({ message: t('order_changes.missing') }, { status: 404, headers: privateNoStore })
}

export async function postOrdersTrackAdjustmentsQuote(request: any) {
  const result = await quoteAdjustment(
    String(request.getParam('token') ?? ''),
    await orderChangeBuyer(request),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  return result.ok
    ? Response.json({ data: result.quote }, { headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

export async function postOrdersTrackAdjustments(request: any) {
  const result = await requestAdjustment(
    String(request.getParam('token') ?? ''),
    await orderChangeBuyer(request),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  return result.ok
    ? Response.json({ data: { adjustment: result.adjustment, quote: result.quote } }, { status: 201, headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

export async function postOrdersTrackAdjustmentPay(request: any) {
  const setup = await payAdjustment(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  return setup
    ? Response.json({ data: setup }, { headers: privateNoStore })
    : Response.json({ message: t('order_changes.missing') }, { status: 404, headers: privateNoStore })
}

/**
 * `POST .../adjustments/{id}/native` - the app pays for a change in the same
 * payment page as its orders, through a link signed for this change alone.
 */
export async function postOrdersTrackAdjustmentNative(request: any) {
  const result = await nativeAdjustmentGrant(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  if (!result)
    return Response.json({ message: t('order_changes.missing') }, { status: 404, headers: privateNoStore })
  if (result.state === 'complete')
    return Response.json({ data: { state: 'complete' } }, { headers: privateNoStore })
  const token = signNativePayment(result.grant)
  return token
    ? Response.json({ data: { state: 'payment', path: `/payment/native#${token}` } }, { headers: privateNoStore })
    : Response.json({ message: t('order_changes.provider_unavailable') }, { status: 503, headers: privateNoStore })
}

export async function postOrdersTrackAdjustmentConfirm(request: any) {
  const result = await confirmAdjustment(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  return result.ok
    ? Response.json({ data: { ok: true } }, { headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

export async function getOrdersTrackRoute(request: RouteRequest<'/orders/track/{token}/route'>) {
  const result = await trackRoadRoute(String(request.getParam('token') ?? ''))
  const headers = { 'Cache-Control': 'private, no-store' }
  return result
    ? Response.json({ data: result.route }, { headers })
    : Response.json({ message: t('order_errors.tracking_missing') }, { status: 404, headers })
  // Each leg's road line is computed once and shared (requestRoadRoute keeps
  // it per leg); the limit bounds how hard one client can lean on the lookup.
}

export async function getOrdersTrackingEvents(request: RouteRequest<'/orders/tracking/events'>) {
  const token = request.header('x-tracking-code') ?? ''
  const stream = await trackOrderChanges(token, request.signal)
  return stream ?? Response.json({ message: t('order_errors.tracking_missing') }, {
    status: 404, headers: { 'Cache-Control': 'private, no-store' },
  })
}

/** A receipt QR opens the public review form without carrying the order token. */
export async function getOrdersTrackReviewCode(request: any) {
  const token = String(request?.getParam?.('token') ?? '')
  const order = await trackOrder(token)

  if (!order?.reviewPath)
    return response.json({ message: t('order_errors.review_code_missing') }, 404)

  const link = new URL(order.reviewPath, storefrontOrigin())
  const svg = tipamiQrSvg(link.href, { size: 176, margin: 2 })

  return new Response(svg, {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  })
}

/** `GET /api/orders/mine` - the buyer’s history. */
export async function getOrdersMine(request: any) {
  const visitor = visitorOf(request)
  const userId = await signedInUserId(request)
  const cursor = request?.query?.cursor
  const before = cursor === undefined ? undefined : deserializeCursor(cursor)
  const requested = request?.query?.orderId
  const orderId = requested === undefined ? undefined : Number(requested)
  if ((cursor !== undefined && (typeof before !== 'number' || !Number.isSafeInteger(before) || before <= 0))
    || (orderId !== undefined && (!Number.isSafeInteger(orderId) || orderId <= 0))) {
    return Response.json({ message: t('purchase_history.invalid_page') }, { status: 422, headers: privateNoStore })
  }

  const perPage = 100
  const [rows, surplusReservations, returning] = await Promise.all([
    ordersForBuyer(visitor, userId, perPage + 1, { before: typeof before === 'number' ? before : undefined }),
    cursor === undefined ? surplusReservationsForBuyer(visitor, userId) : undefined,
    orderId === undefined ? undefined : ordersForBuyer(visitor, userId, 1, { orderId }),
  ])
  const data = rows.slice(0, perPage)
  const nextCursor = rows.length > perPage ? data.at(-1)?.id : null
  const page = toCursorPaginator({ data, meta: { perPage, nextCursor, prevCursor: null } })
  const returningOrder = returning ? returning[0] ?? null : undefined
  return Response.json({ ...page, surplusReservations, returningOrder }, { headers: privateNoStore })
}

export async function postOrderReorder(request: any) {
  const orderId = Number(request?.getParam?.('id') ?? 0)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await buildReorderCart(orderId, buyer)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

export async function postOrderNativeSheet(request: any) {
  const orderId = Number(request?.getParam?.('id') ?? 0)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await prepareNativePaymentSheet(orderId, buyer)
  const headers = { 'Cache-Control': 'private, no-store' }
  if (!res.ok)
    return Response.json({ message: res.reason }, { status: res.status, headers })
  return Response.json({ data: res.sheet }, { headers })
}

export async function getOrderIssues(request: any) {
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
}

export async function postOrderIssues(request: any) {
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
}

export async function postOrderSubstitutionRespond(request: any) {
  const token = String(request?.getParam?.('token') ?? '')
  const uuid = String(request?.getParam?.('uuid') ?? '')
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const res = await respondToSubstitution(token, buyer, uuid, Boolean(body.accept))
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

export async function getOrderKitchenMessages(request: any) {
  const token = String(request?.getParam?.('token') ?? '')
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await buyerKitchenThread(token, buyer)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.data })
}

export async function postOrderKitchenMessages(request: any) {
  const token = String(request?.getParam?.('token') ?? '')
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const res = await sendBuyerKitchenMessage(token, buyer, body.body, body.key)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.data })
}

export async function postOrderBundle(request: any) {
  const parentOrderId = Number(request?.getParam?.('id') ?? 0)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const res = await linkBundleAddOnOrder(parentOrderId, Number(body.addOnOrderId ?? 0), buyer)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

export async function postOrderQuickRate(request: any) {
  const orderId = Number(request?.getParam?.('id') ?? 0)
  const body = await readJsonBody(request)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await quickRateOrder(orderId, buyer, Number(body.stars))
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return Response.json({ data: res }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getReorderShortcuts(request: RouteRequest<'/orders/reorder-shortcuts'>) {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  return response.json({ data: await recentReorderShortcuts(buyer) })
}
