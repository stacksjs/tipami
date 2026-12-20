import { createCsrfCookie, csrfCookieToken } from '@stacksjs/defaults/app/Middleware/Csrf.ts'
import { response, route } from '@stacksjs/router'
import { businessRefBySlug } from '../app/Actions/Business/search'
import { stripeMode } from '../app/Actions/Payment/stripe-mode'
import { accountState } from '../app/Actions/Account/session'
import { linkVisitorToUser } from '../app/Actions/Visitor/identity'
import { canActOnBusiness } from '../app/Actions/Account/access'
import { meState } from '../app/Actions/Account/surfaces'
import { currentLocale, t } from '../app/Actions/Locale/translate'
import { storefrontOrigin } from '../app/Actions/Request/context'
import { confirmDeliveryAddress } from '../app/Actions/Customer/address-confirmation'
import { addressesFor, removeAddress, saveAddress } from '../app/Actions/Customer/addresses'
import { beginShareCheckout, receiveShareBillingWebhook, shareBillingConfigured, shareCheckoutStatus } from '../app/Actions/Csa/billing'
import { changeBilledMembership } from '../app/Actions/Csa/billing-state'
import { join, membershipsFor, plansFor, setMembershipState, updateMembershipAddress } from '../app/Actions/Csa/membership'
import { favoritesFor, toggleFavorite } from '../app/Actions/Favorite/favorites'
import { subscribe } from '../app/Actions/Subscriber/subscribe'
import { pendingRatePath } from '../app/Actions/Review/order-rating'
import { hasReviewed, respondToReview, reviewsFor, statsFor, submitReview, voteOnReview } from '../app/Actions/Review/write'
import { signedInUserId, viewerOf, visitorOf } from '../app/Actions/Request/identity'
import { privateNoStore, refuse } from '../app/Actions/Request/replies'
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
