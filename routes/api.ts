import { createCsrfCookie, csrfCookieToken } from '@stacksjs/defaults/app/Middleware/Csrf.ts'
import { log } from '@stacksjs/logging'
import { response, route } from '@stacksjs/router'
import { toSvg } from 'ts-qr-codes'
import { businessBySlug, businessRefBySlug, searchBusinessPage } from '../app/Actions/Business/search'
import { mergedListingSlug } from '../app/Actions/Business/listing-redirect'
import { menuFor } from '../app/Actions/Order/menu'
import { isOrderTimeAvailable, orderScheduleFor, orderTimesFor } from '../app/Actions/Order/order-times'
import { normalizePlacementKey, placementAttempt } from '../app/Actions/Order/placement-attempt'
import type { PlacedOrder } from '../app/Actions/Order/place'
import { registerActivityToken } from '../app/Actions/Order/activity-push'
import { confirmAdjustment, listAdjustments, nativeAdjustmentGrant, payAdjustment, quoteAdjustment, requestAdjustment } from '../app/Actions/Order/adjustments'
import { createOrder, ordersForBuyer, quoteOrder, trackOrder, trackRoadRoute, updateTrackedDelivery } from '../app/Actions/Order/api'
import { countPromoMiss, promoGuessesExhausted } from '../app/Actions/Order/promo-attempts'
import { surplusReservationsForBuyer } from '../app/Actions/Business/surplus'
import { putGroupLines, readGroupOrder, removeGroupLine, renameGroupMember, setGroupStatus, startGroupOrder } from '../app/Actions/Order/group'
import { trackOrderChanges } from '../app/Actions/Order/tracking-stream'
import { buyerThread, sendBuyerMessage } from '../app/Actions/Order/messages'
import { addBuyerPhoto, readOrderPhoto, removeBuyerPhoto, setGuidePhoto } from '../app/Actions/Order/photos'
import type { DineSplit } from '../app/Actions/Dine/bill'
import { dineBill, freezeDineBill, tableBill } from '../app/Actions/Dine/bill'
import { beginDinePayment, dineBillingConfigured, dinePaymentStatus, receiveDinePaymentWebhook } from '../app/Actions/Dine/billing'
import { stripeMode } from '../app/Actions/Payment/stripe-mode'
import { TAB_SECRET_COOKIE, secretFromCookie, sessionForToken, tabSecretCookie } from '../app/Actions/Dine/tables'
import { checkoutPromos } from '../app/Actions/Merchant/promos'
import { accountState } from '../app/Actions/Account/session'
import { linkVisitorToUser } from '../app/Actions/Visitor/identity'
import { can, canActOnBusiness, canReadStatement, courierFor } from '../app/Actions/Account/access'
import { demoOnly, mayActOn, partyRef } from '../app/Actions/Account/demo-scope'
import { meState } from '../app/Actions/Account/surfaces'
import { catalogLocale, currentLocale, t } from '../app/Actions/Locale/translate'
import { storefrontOrigin } from '../app/Actions/Request/context'
import { confirmDeliveryAddress } from '../app/Actions/Customer/address-confirmation'
import { addressesFor, removeAddress, saveAddress } from '../app/Actions/Customer/addresses'
import { confirmPayment, nativeOrderPayment, paymentNotice, preparePayment } from '../app/Actions/Payment/checkout'
import { prepareGroupCard } from '../app/Actions/Order/group-split'
import { sandboxKeys } from '../app/Actions/Payment/sandbox'
import { readNativeGroupPayment, readNativePayment, signNativePayment } from '../app/Actions/Payment/native-handoff'
import { receiveOrderPaymentWebhook } from '../app/Actions/Payment/order-webhook'
import { beginShareCheckout, receiveShareBillingWebhook, shareBillingConfigured, shareCheckoutStatus } from '../app/Actions/Csa/billing'
import { changeBilledMembership } from '../app/Actions/Csa/billing-state'
import { join, membershipsFor, plansFor, setMembershipState, updateMembershipAddress } from '../app/Actions/Csa/membership'
import { favoritesFor, toggleFavorite } from '../app/Actions/Favorite/favorites'
import { subscribe } from '../app/Actions/Subscriber/subscribe'
import { orderRating, pendingRatePath, rateOrder } from '../app/Actions/Review/order-rating'
import { hasReviewed, respondToReview, reviewsFor, statsFor, submitReview, voteOnReview } from '../app/Actions/Review/write'
import type { PartyType } from '../app/Actions/Money/statements'
import { ledgerCurrency, outstandingBalances, recordPayout, statementCursor, statementFor } from '../app/Actions/Money/statements'
import { settleCourierTransfer } from '../app/Actions/Courier/transfer'
import { uploadedPhoto } from '../app/Actions/Request/body'
import { buyerOf, signedInUserId, viewerOf, visitorOf } from '../app/Actions/Request/identity'
import { demoRefusal, privateNoStore, refuse } from '../app/Actions/Request/replies'
import { registerPlatformExtensionRoutes } from './platform-extensions'

/**
 * Tipami's JSON API, mounted under `/api` and answered by the API process.
 *
 * These call the same functions the server-rendered pages do, so a client and
 * a page cannot drift apart on what counts as open, near, or orderable.
 */

route.get('/csrf', async (request: Request) => {
  const token = csrfCookieToken(request)
  const cookie = createCsrfCookie(request, /^[a-f0-9]{64}$/.test(token) ? token : undefined)
  // The public storefront can terminate TLS at the gateway before reaching this listener.
  const secure = storefrontOrigin().startsWith('https://') && !cookie.endsWith('; Secure')
  // Native HTTP sessions may already have this cookie without exposing their cookie jar to JavaScript.
  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'private, no-store',
      'Set-Cookie': secure ? `${cookie}; Secure` : cookie,
    },
  })
})

/** `GET /api/businesses?lat=&lng=&radius=&q=&type=&open_now=&partners_only=&fulfilment=&sort=&limit=&offset=` */
route.get('/businesses', async (request: any) => {
  const number = (value: unknown): number | undefined => {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  const flag = (value: unknown): boolean => value === '1' || value === 'true'
  const csv = (value: unknown): string[] | undefined => {
    const raw = String(value ?? '').trim()
    if (!raw)
      return undefined
    return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  }
  const fulfilment = request?.query?.fulfilment
  const openNow = request?.query?.open_now

  const page = await searchBusinessPage({
    latitude: number(request?.query?.lat),
    longitude: number(request?.query?.lng),
    radiusMeters: number(request?.query?.radius),
    q: request?.query?.q ? String(request.query.q) : undefined,
    type: request?.query?.type ? String(request.query.type) : undefined,
    openNow: openNow === 'confirmed' ? openNow : flag(openNow),
    partnersOnly: flag(request?.query?.partners_only),
    fulfilment: fulfilment === 'delivery' || fulfilment === 'pickup' || fulfilment === 'dinein' ? fulfilment : undefined,
    dietary: csv(request?.query?.dietary),
    excludeAllergens: csv(request?.query?.exclude_allergens),
    maxPriceTier: number(request?.query?.max_price_tier),
    minRating: number(request?.query?.min_rating),
    maxEtaMinutes: number(request?.query?.max_eta),
    maxDeliveryFeeCents: number(request?.query?.max_delivery_fee),
    hasPromo: flag(request?.query?.has_promo) || undefined,
    offersOnly: flag(request?.query?.offers_only) || undefined,
    localsOnly: flag(request?.query?.locals_only) || undefined,
    rescueOnly: flag(request?.query?.rescue_only) || flag(request?.query?.rescue) || undefined,
    sort: request?.query?.sort as 'distance' | 'rating' | 'name' | 'recommended' | 'eta' | 'delivery_fee' | undefined,
    limit: number(request?.query?.limit),
    offset: number(request?.query?.offset),
  })

  return new Response(JSON.stringify({ ...page, count: page.data.length }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=60',
      'Vary': 'Accept-Language',
    },
  })
})

/** `GET /api/businesses/{slug}` - one business with hours, menu and reviews. */
route.get('/businesses/{slug}', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? request?.params?.slug ?? '')
  const found = await businessBySlug(slug, new Date(), catalogLocale(request))

  if (!found) {
    const destination = await mergedListingSlug(slug)
    if (destination) {
      const url = new URL(request.url)
      return new Response(null, {
        status: 308,
        headers: { Location: `/api/businesses/${encodeURIComponent(destination)}${url.search}`, 'Cache-Control': 'no-store' },
      })
    }
    return response.json({ message: `No business with slug "${slug}".` }, 404)
  }

  return new Response(JSON.stringify({ data: found }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=60',
      'Vary': 'Accept-Language',
    },
  })
})

/**
 * The menu for one business, with modifier groups.
 *
 * `GET /api/businesses/{slug}/menu`
 *
 * Separate from the business endpoint because the ordering screen needs the
 * groups and options, and the browse screens never do. Sending them everywhere
 * would triple a payload most callers throw away.
 */
route.get('/businesses/{slug}/menu', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? request?.params?.slug ?? '')
  const value = new URL(request.url).searchParams.get('scheduledFor')
  const now = new Date()
  const headers = { 'Cache-Control': 'no-store' }
  if (value !== null) {
    const schedule = await orderScheduleFor(slug)
    if (!schedule || !isOrderTimeAvailable(schedule, value, now))
      return Response.json({ code: 'order_time_unavailable', message: t('checkout.order_time_unavailable') }, { status: 422, headers })
  }

  const menu = await menuFor(slug, value === null ? now : new Date(value), catalogLocale(request))

  if (!menu)
    return response.json({ message: `No business with slug "${slug}".` }, 404)

  return Response.json({ data: menu }, { headers })
})

/** The promo codes a restaurant lists at checkout, that work today. */
route.get('/businesses/{slug}/promos', async (request: any) => {
  const data = await checkoutPromos(String(request?.getParam?.('slug') ?? request?.params?.slug ?? ''))
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'no-store' } })
    : response.json({ message: t('promos.missing_business') }, 404)
})

/** Live scheduling options, before the buyer provides a delivery address. */
route.get('/businesses/{slug}/order-times', async (request: any) => {
  const times = await orderTimesFor(String(request?.getParam?.('slug') ?? request?.params?.slug ?? ''))
  return response.json({ data: times }, { headers: { 'Cache-Control': 'no-store' } })
})

/**
 * Place an order.
 *
 * `POST /api/orders`
 *
 * The body names what was chosen; every price is looked up server-side.
 */
route.post('/orders', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const visitor = visitorOf(request)
  if (body?.promoCode && await promoGuessesExhausted(request, visitor))
    return promoGuessesRefused()

  // Resolve the buyer from the signed-in session or the guest browser token.
  const result = await createOrder({ ...body, visitorToken: visitor, tabSecret: tabSecretOf(request, Number(body?.tabId)) || String(body?.tabSecret ?? '') }, await signedInUserId(request))

  if (!result.ok && 'promoRejection' in result && result.promoRejection === 'unknown')
    await countPromoMiss(request, visitor)
  if (!result.ok)
    return Response.json({ message: result.reason, code: 'code' in result ? result.code : undefined }, {
      status: 'code' in result && (result.code === 'order_attempt_conflict' || result.code === 'kitchen_paused') ? 409 : 422,
      headers: privateNoStore,
    })

  return orderReceipt(result)
}).rateLimit(30, 'minute')

/** Too many codes that matched nothing: say so, without looking this one up. */
function promoGuessesRefused(): Response {
  return Response.json({ message: t('checkout.promo_attempts'), code: 'promo_invalid' }, { status: 429, headers: privateNoStore })
}

/**
 * Group orders: one order that several people fill.
 *
 * `POST /api/groups` starts one at a restaurant. Everything else is keyed on
 * its code, which is what the shared link carries, and on who is asking: a
 * member changes their own lines, and only the person who started the group
 * removes anybody else's, stops additions or calls it off. Checking it out is
 * `POST /api/orders` with `groupCode`, like any other order.
 */
function groupViewer(request: any) {
  return signedInUserId(request).then(userId => ({ visitorToken: visitorOf(request), userId }))
}

function groupReply(result: Awaited<ReturnType<typeof readGroupOrder>>, created = false): Response {
  return result.ok
    ? Response.json({ data: result.data }, { status: created ? 201 : 200, headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

route.post('/groups', async (request: any) => {
  return groupReply(await startGroupOrder(await groupViewer(request), await request.all()), true)
}).rateLimit(10, 'minute')

route.get('/groups/{code}', async (request: any) => {
  const business = new URL(request.url).searchParams.get('business') ?? ''
  return groupReply(await readGroupOrder(request.getParam('code'), business, await groupViewer(request)))
})

// No limit by address here: a group order is twenty people behind one office
// connection. Each member is paced on their own, in `putGroupLines`.
route.post('/groups/{code}/lines', async (request: any) => {
  return groupReply(await putGroupLines(request.getParam('code'), await groupViewer(request), await request.all()))
})

route.post('/groups/{code}/name', async (request: any) => {
  return groupReply(await renameGroupMember(request.getParam('code'), await groupViewer(request), await request.all()))
})

route.post('/groups/{code}/lines/{id}/remove', async (request: any) => {
  return groupReply(await removeGroupLine(request.getParam('code'), Number(request.getParam('id')), await groupViewer(request)))
})

route.post('/groups/{code}/status', async (request: any) => {
  const wanted = (await request.all())?.status
  if (wanted !== 'open' && wanted !== 'locked' && wanted !== 'cancelled')
    return Response.json({ message: t('group_order.missing') }, { status: 422, headers: privateNoStore })

  return groupReply(await setGroupStatus(request.getParam('code'), await groupViewer(request), wanted))
})

function orderReceipt({ orderId, trackingToken, fulfilment, scheduledFor, timeZone, pricing, currency, replayed, walletPaymentExpiresAt }: PlacedOrder): Response {
  return Response.json({ data: { orderId, trackingToken, fulfilment, scheduledFor, timeZone, pricing, currency, walletPaymentExpiresAt } }, {
    status: replayed ? 200 : 201,
    headers: privateNoStore,
  })
}

/** Recover the result of a submitted checkout after browser navigation. */
route.get('/orders/attempts/{key}', async (request: any) => {
  const key = normalizePlacementKey(request?.getParam?.('key'))
  const result = key && await placementAttempt(key, { visitorToken: visitorOf(request), userId: await signedInUserId(request) })

  if (!result || result === 'conflict')
    return Response.json({ message: t('checkout.attempt_not_found') }, { status: 404, headers: privateNoStore })

  return orderReceipt(result)
})

/**
 * Quote an order without placing it.
 *
 * `POST /api/orders/quote`
 *
 * The checkout screen needs the fees before anyone commits, and it must be the
 * same arithmetic that will run on submit, not a second implementation in the
 * browser that drifts from it.
 */
route.post('/orders/quote', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const visitor = visitorOf(request)
  if (body?.promoCode && await promoGuessesExhausted(request, visitor))
    return promoGuessesRefused()
  const quote = await quoteOrder({ ...body, visitorToken: visitor, tabSecret: tabSecretOf(request, Number(body?.tabId)) || String(body?.tabSecret ?? '') }, await signedInUserId(request))

  if (!quote.ok && 'promoRejection' in quote && quote.promoRejection === 'unknown')
    await countPromoMiss(request, visitor)
  if (!quote.ok)
    return Response.json({ message: quote.reason, code: 'code' in quote ? quote.code : undefined }, { status: 422, headers: privateNoStore })

  return Response.json({ data: quote.pricing }, { headers: privateNoStore })
}).rateLimit(60, 'minute')

/**
 * An order's public status, by tracking token.
 *
 * `GET /api/orders/track/{token}`
 *
 * Keyed on the token rather than the order id so a customer can watch their
 * order without an account, and cannot watch anybody else's by counting.
 */
route.get('/orders/track/{token}', async (request: any) => {
  const token = String(request?.getParam?.('token') ?? request?.params?.token ?? '')
  const tracked = await trackOrder(token, { visitorToken: visitorOf(request), userId: await signedInUserId(request) })

  if (!tracked)
    return Response.json({ message: t('order_errors.tracking_missing') }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } })

  return Response.json({ data: tracked }, { headers: { 'Cache-Control': 'private, no-store' } })
})

/**
 * `POST /api/orders/track/{token}/delivery` - the buyer corrects what the
 * courier was told: which door, how to hand it over, a number to call.
 */
route.post('/orders/track/{token}/delivery', async (request: any) => {
  const result = await updateTrackedDelivery(
    String(request.getParam('token') ?? ''),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
})

/**
 * `POST /api/orders/track/{token}/activity` - the iPhone app leaves the push
 * token of the order's Live Activity, so the lock screen keeps up with the
 * order while the app is closed. Sent again whenever Apple replaces it.
 */
route.post('/orders/track/{token}/activity', async (request: any) => {
  const result = await registerActivityToken(
    String(request.getParam('token') ?? ''),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: { ok: true } }, { headers })
    : Response.json({ message: t(`order_activity.${result.code}`), code: result.code }, { status: result.status, headers })
}).rateLimit(15, 'minute')

/**
 * Rating an order that has arrived.
 *
 * `GET /api/orders/track/{token}/rating` is what there is to rate, or what was
 * said. `POST` saves the buyer's answers about the courier, the restaurant and
 * each dish, once. Both are the buyer's alone: the tracking code names the
 * order, and the browser or account that placed it has to be the one asking.
 */
route.get('/orders/track/{token}/rating', async (request: any) => {
  const result = await orderRating(String(request.getParam('token') ?? ''), { visitorToken: visitorOf(request), userId: await signedInUserId(request) })
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
})

route.post('/orders/track/{token}/rating', async (request: any) => {
  const result = await rateOrder(
    String(request.getParam('token') ?? ''),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  const headers = { 'Cache-Control': 'private, no-store' }

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
})

/**
 * The buyer and the courier, writing to each other while it is on its way.
 *
 * `GET` and `POST /api/orders/track/{token}/messages`. The buyer's side: the
 * tracking code says which order, the browser or account that placed it says
 * who. Reading the thread marks the courier's lines as seen.
 */
route.get('/orders/track/{token}/messages', async (request: any) => {
  const result = await buyerThread(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)))

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
})

route.post('/orders/track/{token}/messages', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await sendBuyerMessage(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), body?.body)

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
})

/**
 * Photographs on an order.
 *
 * `POST /api/orders/track/{token}/photos` takes one file in the field `photo`
 * and a `kind`: `instruction` (the buyer shows the courier the door) or `dish`
 * (the buyer's picture of the food, once it has arrived). `DELETE
 * .../photos/{uuid}` takes one of the buyer's own back. See photos.ts for who
 * may add what, and when.
 */
route.post('/orders/track/{token}/photos', async (request: any) => {
  const upload = await uploadedPhoto(request)
  const result = await addBuyerPhoto(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), upload.kind, upload.bytes)

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateNoStore })
    : Response.json({ message: result.reason, code: result.code }, { status: result.status, headers: privateNoStore })
})

route.delete('/orders/track/{token}/photos/{uuid}', async (request: any) => {
  const result = await removeBuyerPhoto(
    String(request.getParam('token') ?? ''),
    buyerOf(request, await signedInUserId(request)),
    String(request.getParam('uuid') ?? ''),
  )

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateNoStore })
    : Response.json({ message: result.reason, code: result.code }, { status: result.status, headers: privateNoStore })
})

/** `POST /api/orders/track/{token}/guide-photo` - keep the courier's photograph to show the next courier the spot. */
route.post('/orders/track/{token}/guide-photo', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await setGuidePhoto(String(request.getParam('token') ?? ''), buyerOf(request, await signedInUserId(request)), body?.save)

  return result.ok
    ? Response.json({ data: result.data }, { headers: privateNoStore })
    : Response.json({ message: result.reason, code: result.code }, { status: result.status, headers: privateNoStore })
})

/**
 * A photograph's bytes.
 *
 * `GET /api/orders/photos/{uuid}`. Private to the people the photograph is
 * for, and answered the same way for "not yours" and "no such photograph". A
 * dish under a published review is the one kind anybody may fetch and keep.
 */
route.get('/orders/photos/{uuid}', async (request: any) => {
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
})

async function orderChangeBuyer(request: any) {
  return { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
}

route.get('/orders/track/{token}/adjustments', async (request: any) => {
  const data = await listAdjustments(String(request.getParam('token') ?? ''), await orderChangeBuyer(request))
  return data
    ? Response.json({ data }, { headers: privateNoStore })
    : Response.json({ message: t('order_changes.missing') }, { status: 404, headers: privateNoStore })
})

route.post('/orders/track/{token}/adjustments/quote', async (request: any) => {
  const result = await quoteAdjustment(
    String(request.getParam('token') ?? ''),
    await orderChangeBuyer(request),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  return result.ok
    ? Response.json({ data: result.quote }, { headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
})

route.post('/orders/track/{token}/adjustments', async (request: any) => {
  const result = await requestAdjustment(
    String(request.getParam('token') ?? ''),
    await orderChangeBuyer(request),
    typeof request?.all === 'function' ? await request.all() : request?.body ?? {},
  )
  return result.ok
    ? Response.json({ data: { adjustment: result.adjustment, quote: result.quote } }, { status: 201, headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
})

route.post('/orders/track/{token}/adjustments/{id}/pay', async (request: any) => {
  const setup = await payAdjustment(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  return setup
    ? Response.json({ data: setup }, { headers: privateNoStore })
    : Response.json({ message: t('order_changes.missing') }, { status: 404, headers: privateNoStore })
})

/**
 * `POST .../adjustments/{id}/native` - the app pays for a change in the same
 * payment page as its orders, through a link signed for this change alone.
 */
route.post('/orders/track/{token}/adjustments/{id}/native', async (request: any) => {
  const result = await nativeAdjustmentGrant(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  if (!result)
    return Response.json({ message: t('order_changes.missing') }, { status: 404, headers: privateNoStore })
  if (result.state === 'complete')
    return Response.json({ data: { state: 'complete' } }, { headers: privateNoStore })
  const token = signNativePayment(result.grant)
  return token
    ? Response.json({ data: { state: 'payment', path: `/payment/native#${token}` } }, { headers: privateNoStore })
    : Response.json({ message: t('order_changes.provider_unavailable') }, { status: 503, headers: privateNoStore })
})

route.post('/orders/track/{token}/adjustments/{id}/confirm', async (request: any) => {
  const result = await confirmAdjustment(String(request.getParam('token') ?? ''), await orderChangeBuyer(request), String(request.getParam('id') ?? ''))
  return result.ok
    ? Response.json({ data: { ok: true } }, { headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
})

route.get('/orders/track/{token}/route', async (request) => {
  const result = await trackRoadRoute(String(request.getParam('token') ?? ''))
  const headers = { 'Cache-Control': 'private, no-store' }
  return result
    ? Response.json({ data: result.route }, { headers })
    : Response.json({ message: t('order_errors.tracking_missing') }, { status: 404, headers })
  // Each leg's road line is computed once and shared (requestRoadRoute keeps
  // it per leg); the limit bounds how hard one client can lean on the lookup.
}).rateLimit(60, 'minute')

route.get('/orders/tracking/events', async (request) => {
  const token = request.header('x-tracking-code') ?? ''
  const stream = await trackOrderChanges(token, request.signal)
  return stream ?? Response.json({ message: t('order_errors.tracking_missing') }, {
    status: 404, headers: { 'Cache-Control': 'private, no-store' },
  })
}).rateLimit(30, 'minute')

/** A receipt QR opens the public review form without carrying the order token. */
route.get('/orders/track/{token}/review-code', async (request: any) => {
  const token = String(request?.getParam?.('token') ?? '')
  const order = await trackOrder(token)

  if (!order?.reviewPath)
    return response.json({ message: t('order_errors.review_code_missing') }, 404)

  const link = new URL(order.reviewPath, storefrontOrigin())
  const svg = toSvg(link.href, { size: 176, margin: 2 })

  return new Response(svg, {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  })
})

/**
 * Resolve a scanned table code.
 *
 * `GET /api/table-sessions/{token}`
 *
 * Scans use the printed token. Merchant table management uses numeric IDs.
 *
 * Opens a tab if the table has none. Scanning is what opens a tab: asking
 * someone to press "start a tab" after they have already scanned the code is a
 * step that exists only in the data model.
 */
route.get('/table-sessions/{token}', async (request: any) => {
  const token = String(request?.getParam?.('token') ?? request?.params?.token ?? '')
  const reference = new URL(request.url).searchParams.get('bill') ?? undefined
  const result = await sessionForToken(token, { secret: tabSecretOf(request), billReference: reference })

  if (!result.ok && result.reason === 'tab_private')
    return Response.json({ message: t('table.error_tab_private'), code: 'tab_private' }, { status: 403, headers: privateNoStore })
  if (!result.ok)
    return Response.json({ message: t('table.code_no_match'), code: 'table_not_found' }, { status: 404, headers: privateNoStore })

  const { session, joinSecret } = result
  // A receipt's bill reference was checked against this tab by sessionForToken.
  const bill = session.tab.status === 'open'
    ? null
    : reference !== undefined ? await dineBill(session.tab.id) : await tableBill(token, session.tab.id, joinSecret ?? '')

  if (reference !== undefined && bill?.reference !== reference)
    return Response.json({ message: t('table.code_no_match'), code: 'table_not_found' }, { status: 404, headers: privateNoStore })

  const headers: Record<string, string> = { ...privateNoStore }
  if (joinSecret)
    headers['Set-Cookie'] = tabSecretCookieHeader(session.tab.id, joinSecret)

  return Response.json({ data: { ...session, bill, testCheckout: dineBillingConfigured(), joinSecret } }, { headers })
})

/**
 * The secret that reaches a dine-in tab (see `Dine/tables.ts`): the native app
 * and an invite link send it as `X-Tab-Secret`, the web keeps it in an
 * httpOnly cookie set when the tab is opened or joined.
 */
function tabSecretOf(request: any, tabId?: number): string {
  const header = String(request?.headers?.get?.('x-tab-secret') ?? '').trim()
  if (header)
    return header
  const cookies = String(request?.headers?.get?.('cookie') ?? '')
  const match = new RegExp(`(?:^|;\\s*)${TAB_SECRET_COOKIE}=([^;]+)`).exec(cookies)
  return match ? secretFromCookie(decodeURIComponent(match[1]!), tabId) : ''
}

function tabSecretCookieHeader(tabId: number, secret: string): string {
  const cookie = `${TAB_SECRET_COOKIE}=${encodeURIComponent(tabSecretCookie(tabId, secret))}; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax`
  return storefrontOrigin().startsWith('https://') ? `${cookie}; Secure` : cookie
}

/** Begin the payment stage for a table whose rounds have all been served. */
route.post('/tabs/{id}/bill', async (request: any) => {
  const tabId = Number(request?.getParam?.('id') ?? 0)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const requested = body?.split
  let split: DineSplit | undefined
  if (requested?.mode === 'single_payer')
    split = { mode: 'single_payer' }
  else if (requested?.mode === 'even')
    split = { mode: 'even', diners: requested.diners }
  else if (requested?.mode === 'by_item' && Array.isArray(requested.assignments)
    && requested.assignments.every((item: any) => Number.isSafeInteger(item?.itemId) && Number.isSafeInteger(item?.diner)))
    split = { mode: 'by_item', diners: requested.diners, assignments: requested.assignments }

  if (!split)
    return Response.json({ reason: 'invalid_split' }, { status: 422, headers: privateNoStore })
  if (!dineBillingConfigured())
    return Response.json({ reason: 'billing_unavailable' }, { status: 503, headers: privateNoStore })

  const result = await freezeDineBill(String(body?.tableCode ?? ''), tabId, tabSecretOf(request, tabId), split)
  return Response.json(result.ok ? { data: result.bill } : { reason: result.reason }, {
    status: result.ok ? 200 : result.reason === 'table_not_found' ? 404 : 422,
    headers: privateNoStore,
  })
})

route.post('/tabs/{id}/bill/status', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const tabId = Number(request?.getParam?.('id') ?? 0)
  const bill = await tableBill(String(body?.tableCode ?? ''), tabId, tabSecretOf(request, tabId))
  const known = bill && bill.reference === body?.reference
  return Response.json(known ? { data: bill } : { reason: 'table_not_found' }, {
    status: known ? 200 : 404, headers: privateNoStore,
  })
})

route.post('/tabs/{id}/shares/{number}/checkout', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const tabId = Number(request?.getParam?.('id') ?? 0)
  const result = await beginDinePayment(
    String(body?.tableCode ?? ''),
    tabId,
    tabSecretOf(request, tabId),
    Number(request?.getParam?.('number') ?? 0),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    currentLocale(),
  )
  return Response.json(result.checkoutUrl ? { data: { checkoutUrl: result.checkoutUrl } } : { reason: result.reason }, {
    status: result.status, headers: privateNoStore,
  })
})

route.get('/dine-checkout/{reference}', async (request: any) => {
  const result = await dinePaymentStatus(String(request?.getParam?.('reference') ?? ''), {
    visitorToken: visitorOf(request), userId: await signedInUserId(request),
  })
  return Response.json(result ? { data: result } : { reason: 'share_unavailable' }, {
    status: result ? 200 : 404, headers: privateNoStore,
  })
})

route.post('/dine/billing/webhook', receiveDinePaymentWebhook).skipCsrf()

/**
 * Statements.
 *
 * `GET /api/money/{partyType}/{id}` and `GET /api/money/balances`
 *
 * Every figure is a sum over the ledger, never recomputed from orders: one
 * place decides what a party is owed, and every screen reads it.
 * For the next page, pass the selected currency and the returned nextCursor as before.
 */
route.get('/money/balances', async (request: any) => {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'earnings.read.all'))
    return refuse(viewer)

  // The public demo operator sees the demo's own places and couriers, never
  // a real merchant's or courier's money, nor the platform's.
  const balances = await demoOnly(viewer, await outstandingBalances(), balance => partyRef(balance.partyType, balance.partyId))
  return Response.json({ data: balances }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.get('/money/{partyType}/{id}', async (request: any) => {
  const partyType = String(request?.getParam?.('partyType') ?? '')
  const partyId = Number(request?.getParam?.('id') ?? 0)

  if (!['business', 'courier', 'platform', 'tax'].includes(partyType))
    return response.json({ message: 'Party must be business, courier, platform or tax.' }, 422)

  const viewer = await viewerOf(request)

  if (!await canReadStatement(viewer, partyType, partyId))
    return refuse(viewer)
  if (!await mayActOn(viewer, partyRef(partyType, partyId)))
    return demoRefusal()

  const requestedCurrency = request?.query?.currency
  const currency = ledgerCurrency(requestedCurrency)
  if (!Number.isSafeInteger(partyId) || partyId < 0 || (requestedCurrency !== undefined && !currency))
    return response.json({ message: t('earnings.payout_error_invalid') }, 422)

  const requestedCursor = request?.query?.before
  const before = statementCursor(requestedCursor)
  if (requestedCursor !== undefined && (!before || !currency))
    return response.json({ message: t('earnings.invalid_cursor') }, 422)

  const statement = await statementFor(partyType as PartyType, partyId, currency, before, { operator: can(viewer, 'payouts.record') })

  if (!statement)
    return response.json({ message: t('earnings.no_statement') }, 404)

  return Response.json({ data: statement }, { headers: { 'Cache-Control': 'private, no-store' } })
})

/** `POST /api/money/{partyType}/{id}/payout` */
route.post('/money/{partyType}/{id}/payout', async (request: any) => {
  const partyType = String(request?.getParam?.('partyType') ?? '')
  const partyId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)

  if (!can(viewer, 'payouts.record'))
    return refuse(viewer)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  if (partyType !== 'business' && partyType !== 'courier')
    return response.json({ message: t('earnings.payout_error_party') }, 422)

  if (typeof body?.amountCents !== 'number' || (body.currency !== undefined && typeof body.currency !== 'string')
    || (body.requestId !== undefined && typeof body.requestId !== 'string'))
    return response.json({ message: t('earnings.payout_error_invalid') }, 422)

  if (partyType === 'courier') {
    if (!await mayActOn(viewer, { courier: partyId, money: true }))
      return response.json({ message: t('earnings.payout_error_demo_scope'), code: 'demo_scope' }, 403)
    const transfer = await settleCourierTransfer(partyId, body.amountCents, ledgerCurrency(body.currency), body.requestId?.toLowerCase())
    const headers = { 'Cache-Control': 'private, no-store' }
    if (!transfer.ok)
      return Response.json({ message: t(`earnings.courier_transfer_error_${transfer.reason}`) }, {
        status: transfer.reason === 'conflict' ? 409 : 422, headers,
      })
    return Response.json({ data: { state: transfer.state } }, { status: transfer.state === 'settled' ? 200 : 202, headers })
  }

  const result = await recordPayout(partyType, partyId, body.amountCents, { currency: body.currency, requestId: body.requestId, operator: viewer })

  if (!result.ok)
    return response.json({ message: t(`earnings.payout_error_${result.reason}`), code: result.reason }, result.reason === 'conflict' ? 409 : result.reason === 'demo_scope' ? 403 : 422)

  return response.json({ data: { paidCents: result.paidCents, currency: result.currency } })
})

/**
 * `GET /api/businesses/{slug}/reviews?page=&sort=&q=`
 *
 * One page of reviews (`reviews`, and `pagination` as the canonical simple
 * paginator without its rows), the rating chart, and what this reader may do.
 */
route.get('/businesses/{slug}/reviews', async (request: any) => {
  const place = await businessRefBySlug(String(request?.getParam?.('slug') ?? ''))

  if (!place)
    return response.json({ message: 'That business is not listed.' }, 404)

  const businessId = place.id
  const userId = await signedInUserId(request)
  const url = new URL(request.url)
  const visitor = visitorOf(request)

  const [page, stats, wroteOne] = await Promise.all([
    reviewsFor(businessId, visitor, userId, {
      page: url.searchParams.get('page'),
      sort: url.searchParams.get('sort'),
      query: url.searchParams.get('q'),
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
})

/**
 * `POST /api/businesses/{slug}/reviews`
 *
 * Published at once only with a delivered or completed order from here behind
 * it; otherwise held for a moderator (`held: true`). A browser token is free
 * to mint, so writing is also paced per address.
 */
route.post('/businesses/{slug}/reviews', async (request: any) => {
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
}).rateLimit(10, 'hour')

/** `POST /api/reviews/{id}/helpful` */
route.post('/reviews/{id}/helpful', async (request: any) => {
  const result = await voteOnReview(Number(request?.getParam?.('id') ?? 0), visitorOf(request), true, await signedInUserId(request))

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { voted: result.voted, helpfulCount: result.helpfulCount } })
}).rateLimit(30, 'minute')

/** `POST /api/reviews/{id}/respond` */
route.post('/reviews/{id}/respond', async (request: any) => {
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
})

/** `GET /api/saved` and `POST /api/businesses/{slug}/save` */
route.get('/saved', async (request: any) => {
  const data = await favoritesFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/businesses/{slug}/save', async (request: any) => {
  const body = await request.all()
  const saved = typeof body?.saved === 'boolean' ? body.saved : undefined
  const result = await toggleFavorite(String(request?.getParam?.('slug') ?? ''), visitorOf(request), await signedInUserId(request), saved)

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { saved: result.saved } })
})

/**
 * `POST /api/subscribe`
 *
 * The one endpoint here that takes something from a stranger and keeps it, so
 * it is the one that most needs to say as little back as it can: the same
 * answer for a new address and one already on the list, because otherwise it
 * reports whether a given person signed up to anybody who asks.
 */
route.post('/subscribe', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await subscribe(body?.email, body?.source)

  if (!result.ok)
    return response.json({ message: result.error }, 422)

  return response.json({ data: { ok: true } })
}).rateLimit(10, 'minute')

/** `GET /api/orders/mine` - the buyer’s history. */
route.get('/orders/mine', async (request: any) => {
  const visitor = visitorOf(request)
  const userId = await signedInUserId(request)
  const [data, surplusReservations] = await Promise.all([
    ordersForBuyer(visitor, userId),
    surplusReservationsForBuyer(visitor, userId),
  ])
  return Response.json({ data, surplusReservations }, { headers: privateNoStore })
})

/**
 * Payment.
 *
 * Sandbox only. `preparePayment` refuses a live Stripe key outright, so these
 * endpoints cannot be pointed at a real account by configuration alone.
 */
route.post('/payment/order-webhook', request => receiveOrderPaymentWebhook(request)).skipCsrf()

route.get('/payment/notice', async () => {
  return response.json({ data: paymentNotice() })
})

function paymentConfirmed(result: { ok: true, processing?: true, sepaDebit?: true }): Response {
  const data = result.processing
    ? { ok: true, processing: true, ...(result.sepaDebit ? { sepaDebit: true } : {}) }
    : { ok: true }
  return Response.json({ data }, { headers: privateNoStore })
}

route.post('/payment/{orderId}/native', async (request) => {
  const payment = await nativeOrderPayment(Number(request.getParam('orderId')), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })
  if (!payment)
    return Response.json({ message: t('payment_errors.missing') }, { status: 404, headers: privateNoStore })
  if (payment.state !== 'payment')
    return Response.json({ data: { state: payment.state } }, { headers: privateNoStore })
  const token = signNativePayment(payment.grant)
  return token
    ? Response.json({ data: { state: 'payment', path: `/payment/native#${token}` } }, { headers: privateNoStore })
    : Response.json({ message: t('payment_errors.unavailable') }, { status: 503, headers: privateNoStore })
})

async function nativeSharePayment(grant: NonNullable<ReturnType<typeof readNativeGroupPayment>>, confirm: boolean) {
  const headers = privateNoStore
  const card = await prepareGroupCard(grant.code, grant.shareUuid, grant, undefined, confirm ? 'verify' : 'resume')
  if (!card.ok)
    return Response.json({ message: card.reason }, { status: card.status, headers })
  if (card.state === 'paid' || card.state === 'processing')
    return Response.json({ data: { ok: true, configured: false, paid: card.state === 'paid', processing: card.state === 'processing' } }, { headers })
  if (confirm || card.state !== 'ready')
    return Response.json({ message: t('payment_errors.not_completed') }, { status: 409, headers })
  const keys = sandboxKeys()
  if ('reason' in keys)
    return Response.json({ message: keys.reason }, { status: 503, headers })
  return Response.json({ data: {
    configured: true, publishableKey: keys.publishable, clientSecret: card.clientSecret,
    amountCents: card.amountCents, currency: card.currency,
  } }, { headers })
}

// Browser observations are untrusted diagnostics. Never log grants, provider IDs,
// request bodies or failure messages, and never use a report to settle an order.
function recordNativePaymentResponse(
  grant: NonNullable<ReturnType<typeof readNativePayment>>,
  step: 'intent' | 'confirm',
  status: number,
  outcome: 'ready' | 'unavailable' | 'paid' | 'processing' | 'rejected',
  reported?: unknown,
) {
  const valid = reported === 'provider' || reported === 'transport'
    || (typeof reported === 'number' && Number.isInteger(reported) && reported >= 100 && reported <= 599)
  log.info('Native payment response', {
    orderId: grant.orderId,
    subject: grant.changeId ? 'adjustment' : 'order',
    step,
    status,
    outcome,
    ...(valid ? { browserConfirmation: reported } : {}),
  })
}

route.post('/payment/native/intent', async (request) => {
  const body = await request.all()
  const token = body?.token
  const share = readNativeGroupPayment(token)
  if (share)
    return nativeSharePayment(share, false)
  const grant = readNativePayment(token)
  const setup = grant && (grant.changeId && grant.trackingToken
    ? await payAdjustment(grant.trackingToken, grant, grant.changeId)
    : await preparePayment(grant.orderId, grant))
  const response = setup
    ? Response.json({ data: setup }, { headers: privateNoStore })
    : Response.json({ message: t('checkout.native_payment_reopen') }, { status: 404, headers: privateNoStore })
  if (grant) {
    const outcome = !setup ? 'rejected' : setup.paid ? 'paid' : setup.processing ? 'processing' : setup.configured ? 'ready' : 'unavailable'
    recordNativePaymentResponse(grant, 'intent', response.status, outcome, body?.confirmationStatus)
  }
  return response
})

route.post('/payment/native/confirm', async (request) => {
  const body = await request.all()
  const share = readNativeGroupPayment(body?.token)
  if (share)
    return nativeSharePayment(share, true)
  const grant = readNativePayment(body?.token)
  if (!grant)
    return Response.json({ message: t('checkout.native_payment_reopen') }, { status: 404, headers: privateNoStore })

  const result = grant.changeId && grant.trackingToken
    ? await confirmAdjustment(grant.trackingToken, grant, grant.changeId)
    : await confirmPayment(typeof body?.transactionId === 'string' ? body.transactionId : '', grant)
  const response = result.ok
    ? paymentConfirmed(result)
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
  recordNativePaymentResponse(grant, 'confirm', response.status, !result.ok ? 'rejected' : 'processing' in result && result.processing ? 'processing' : 'paid')
  return response
})

route.post('/payment/{orderId}/intent', async (request: any) => {
  const setup = await preparePayment(Number(request?.getParam?.('orderId') ?? 0), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })

  return setup
    ? Response.json({ data: setup }, { headers: privateNoStore })
    : Response.json({ message: t('payment_errors.missing') }, { status: 404, headers: privateNoStore })
})

route.post('/payment/confirm', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await confirmPayment(typeof body?.transactionId === 'string' ? body.transactionId : '', {
    expectedOrderId: body?.orderId,
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })

  return result.ok
    ? paymentConfirmed(result)
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
})

/**
 * CSA shares.
 *
 * A farm's plans are public. Memberships belong to the buyer.
 */
route.get('/csa/{slug}/plans', async (request: any) => {
  const plans = await plansFor(String(request?.getParam?.('slug') ?? ''))
  const testCheckout = shareBillingConfigured()
  // `testCheckout` says Stripe checkout is configured; `paymentMode` says whether it moves real money.
  const paymentMode = stripeMode()
  return response.json({ data: plans.map(plan => ({ ...plan, testCheckout, paymentMode })) })
})

route.get('/csa/mine', async (request: any) => {
  const data = await membershipsFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/csa/join', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const input = {
    planId: Number(body?.planId ?? 0),
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    name: String(body?.name ?? 'Guest'),
    fulfilment: body?.fulfilment === 'delivery' ? 'delivery' : 'pickup',
    deliveryAddressId: Number(body?.deliveryAddressId) || undefined,
    deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
    note: String(body?.note ?? ''),
  } as const

  if (shareBillingConfigured()) {
    const result = await beginShareCheckout(input, currentLocale())
    return Response.json(result.checkoutUrl ? { data: { checkoutUrl: result.checkoutUrl } } : { message: result.reason }, {
      status: result.status, headers: privateNoStore,
    })
  }

  const result = await join(input)
  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { subscriptionId: result.subscriptionId, nextBoxAt: result.nextBoxAt } }, 201)
})

route.get('/csa/checkout/{checkoutId}', async (request: any) => {
  const status = await shareCheckoutStatus(String(request?.getParam?.('checkoutId') ?? ''), visitorOf(request), await signedInUserId(request))
  return Response.json(status ? { data: status } : { message: t('shares.request_failed') }, {
    status: status ? 200 : 404, headers: privateNoStore,
  })
})

route.post('/csa/billing/webhook', receiveShareBillingWebhook).skipCsrf()

route.post('/csa/mine/{id}/address', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await updateMembershipAddress(Number(request?.getParam?.('id') ?? 0), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    deliveryAddressId: Number(body?.deliveryAddressId) || undefined,
    deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
  })
  const headers = { 'Cache-Control': 'private, no-store' }
  return result.ok
    ? Response.json({ data: { ok: true } }, { headers })
    : Response.json({ message: result.reason }, { status: 422, headers })
})

route.post('/csa/{id}/{action}', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const id = Number(request?.getParam?.('id') ?? 0)
  const action = request?.getParam?.('action')
  if (action !== 'pause' && action !== 'resume' && action !== 'cancel')
    return response.json({ message: t('shares.request_failed') }, 422)
  const visitor = visitorOf(request)
  const user = await signedInUserId(request)
  const until = String(body?.until ?? '')
  const result = await changeBilledMembership(id, visitor, user, action, until)
    ?? await setMembershipState(id, visitor, action, until, user)

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { status: result.status, nextBoxAt: result.nextBoxAt } })
})

/** `GET /api/addresses`, `POST /api/addresses`, `POST /api/addresses/{id}/remove` */
route.get('/addresses', async (request: any) => {
  const data = await addressesFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/addresses/confirm', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await confirmDeliveryAddress({
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    businessSlug: String(body?.businessSlug ?? '').slice(0, 120),
    line: String(body?.line ?? ''),
    city: String(body?.city ?? ''),
    postalCode: String(body?.postalCode ?? ''),
  })
  const headers = { 'Cache-Control': 'private, no-store' }
  if (!result.ok)
    return Response.json({ message: result.reason }, { status: result.status, headers })

  return Response.json({ data: { ...result.address, verifiedMarket: result.market, confirmationToken: result.token } }, { headers })
}).middleware('throttle:20,1')

route.post('/addresses', async (request: any) => {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await saveAddress({
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    label: String(body?.label ?? 'Home'),
    line: String(body?.line ?? ''),
    city: String(body?.city ?? ''),
    postalCode: String(body?.postalCode ?? ''),
    confirmationToken: body?.confirmationToken,
    notes: String(body?.notes ?? ''),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return Response.json({ data: result.address }, { status: 201, headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/addresses/{id}/remove', async (request: any) => {
  const removed = await removeAddress(Number(request?.getParam?.('id') ?? 0), visitorOf(request), await signedInUserId(request))

  if (!removed)
    return response.json({ message: 'Address not found.' }, 404)

  return response.json({ data: { ok: true } })
})

/**
 * Accounts.
 *
 * Optional by design: everything here works from a browser token, and an
 * account exists so the same list appears on a second device. The framework's
 * own `/login` and `/register` handle credentials; these two cover what this
 * app adds on top.
 */
route.get('/account', async (request: any) => {
  const userId = await signedInUserId(request)

  return response.json({ data: await accountState(userId, visitorOf(request)) })
})

/**
 * `GET /api/me` - who is signed in, what they run, and what that opens.
 *
 * The operator screens ask this instead of taking a slug out of the URL. See
 * app/Actions/Account/surfaces.ts.
 */
route.get('/me', async (request: any) => {
  const viewer = await viewerOf(request)
  const state = await meState(viewer)

  if (!state)
    return response.json({ message: 'Sign in first.' }, 401)

  return response.json({ data: state })
})

/** `POST /api/account/link` - carry this browser's history onto an account. */
route.post('/account/link', async (request: any) => {
  const userId = await signedInUserId(request)

  if (!userId)
    return response.json({ message: 'Sign in first.' }, 401)

  return response.json({ data: await linkVisitorToUser(userId, visitorOf(request)) })
})

route.health()

registerPlatformExtensionRoutes()
