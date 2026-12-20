import { createCsrfCookie, csrfCookieToken } from '@stacksjs/defaults/app/Middleware/Csrf.ts'
import { response, route } from '@stacksjs/router'
import { stripeMode } from '../app/Actions/Payment/stripe-mode'
import { accountState } from '../app/Actions/Account/session'
import { linkVisitorToUser } from '../app/Actions/Visitor/identity'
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
import { signedInUserId, viewerOf, visitorOf } from '../app/Actions/Request/identity'
import { privateNoStore } from '../app/Actions/Request/replies'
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
