import type { RouteRequest } from '../Request/route-request'
import { accountState } from './session'
import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { customerForBuyer, linkVisitorToUser } from '../Visitor/identity'
import { businessesFor, can, teamRoleCan } from './access'
import { canImpersonateUsers } from './impersonation'
import { meState } from './surfaces'
import { currentLocale, t } from '../Locale/translate'
import { confirmDeliveryAddress } from '../Customer/address-confirmation'
import { addressesFor, removeAddress, saveAddress } from '../Customer/addresses'
import { favoritesFor, toggleFavorite } from '../Favorite/favorites'
import { subscribe } from '../Subscriber/subscribe'
import { submitMenuPhotoReward } from '../Media/dish-photo-rewards'
import { activateMembershipPass, cancelMembershipPass, confirmMembershipCheckout } from '../Loyalty/membership-pass'
import { membershipSummary } from '../Loyalty/membership-summary'
import { buyerLoyaltyOverview, getOrCreateReferralCode, redeemLoyaltyCard, redeemReferralCode, referralOverview, sendReferralVerification } from '../Loyalty/rewards'
import { getMarketplaceConfig } from '../Config/marketplace'
import { registerPushDevice, unregisterPushDevice } from '../Notify/dispatch'
import { readJsonBody } from '../Request/body'
import { impersonationOf, signedInUserId, viewerOf, visitorOf } from '../Request/identity'
import { errorReply, privateNoStore, refuse, refuseSupportViewWrite } from '../Request/replies'

export async function postBusinessSave(request: any) {
  const blocked = refuseSupportViewWrite(request)
  if (blocked)
    return blocked
  const body = await request.all()
  const saved = typeof body?.saved === 'boolean' ? body.saved : undefined
  const result = await toggleFavorite(String(request?.getParam?.('slug') ?? ''), visitorOf(request), await signedInUserId(request), saved)

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { saved: result.saved } })
}

/**
 * `POST /api/subscribe`
 *
 * The one endpoint here that takes something from a stranger and keeps it, so
 * it is the one that most needs to say as little back as it can: the same
 * answer for a new address and one already on the list, because otherwise it
 * reports whether a given person signed up to anybody who asks.
 */
export async function postSubscribe(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await subscribe(body?.email, body?.source)

  if (!result.ok)
    return response.json({ message: result.error }, 422)

  return response.json({ data: { ok: true } })
}

export async function postAddressesConfirm(request: any) {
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
}

export async function postAddresses(request: any) {
  const blocked = refuseSupportViewWrite(request)
  if (blocked)
    return blocked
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
}

export async function postAddressRemove(request: any) {
  const blocked = refuseSupportViewWrite(request)
  if (blocked)
    return blocked
  const removed = await removeAddress(Number(request?.getParam?.('id') ?? 0), visitorOf(request), await signedInUserId(request))

  if (!removed)
    return errorReply(404, 'address_not_found', t('replies.address_not_found'))

  return response.json({ data: { ok: true } })
}

/**
 * `GET /api/me` - who is signed in, what they run, and what that opens.
 *
 * The operator screens ask this instead of taking a slug out of the URL. See
 * app/Actions/Account/surfaces.ts.
 */
export async function getMe(request: any) {
  const viewer = await viewerOf(request)
  const state = await meState(viewer)

  if (!state)
    return refuse(null)

  const impersonation = await impersonationOf(request)
  const canImpersonate = !impersonation && await canImpersonateUsers(viewer?.id)

  return Response.json(
    { data: { ...state, canImpersonate, ...(impersonation ? { impersonation } : {}) } },
    { headers: privateNoStore },
  )
}

/** `POST /api/account/link` - carry this browser's history onto an account. */
export async function postAccountLink(request: any) {
  const userId = await signedInUserId(request)

  if (!userId)
    return refuse(null)

  return response.json({ data: await linkVisitorToUser(userId, visitorOf(request)) })
}

async function normalizedPushDeviceId(raw: unknown): Promise<string | null> {
  if (typeof raw !== 'string' || raw.trim() !== raw)
    return null
  const check = await validateActionPayload({ deviceId: raw }, { deviceId: 'uuid:4' })
  return check.valid ? String(check.validated.deviceId) : null
}

/**
 * `POST /api/push/register` - sign this phone up for its owner's orders
 * (unless `orders` is false) and, with `businessIds`, for kitchens', or bring
 * an earlier sign-up up to date. `deviceId` is the phone's own random UUID.
 */
export async function postPushRegister(request: any) {
  const body = await readJsonBody(request)
  const viewer = await viewerOf(request)
  // An earlier version of the API named one kitchen.
  const asked: unknown = body.businessIds ?? (body.businessId == null ? [] : [body.businessId])
  if (!Array.isArray(asked) || asked.length > 50)
    return errorReply(422, 'business_id_invalid', t('replies.business_id_invalid'))
  const parsedIds: number[] = []
  for (const id of asked) {
    if (typeof id !== 'number' && (typeof id !== 'string' || !/^\d+$/.test(id)))
      return errorReply(422, 'business_id_invalid', t('replies.business_id_invalid'))
    const idCheck = await validateActionPayload({ id: Number(id) }, { id: 'positive-id' })
    if (!idCheck.valid)
      return errorReply(422, 'business_id_invalid', t('replies.business_id_invalid'))
    parsedIds.push(Number(idCheck.validated.id))
  }
  let businessIds: number[] = []
  if (parsedIds.length) {
    // Somebody taken off one team goes on hearing from the others.
    const theirs = can(viewer, 'business.board') ? await businessesFor(viewer) : []
    businessIds = parsedIds.filter(id => theirs.some(business => business.id === id && teamRoleCan(business.role, 'business.board')))
    if (!businessIds.length)
      return refuse(viewer)
  }
  const userId = viewer?.id ?? null
  const visitor = visitorOf(request)
  // A kitchen's phone rings for its orders, not for what its operator eats.
  const customerId = body.orders === false ? null : await customerForBuyer(visitor, userId)
  const res = await registerPushDevice({
    deviceId: await normalizedPushDeviceId(body.deviceId),
    userId,
    customerId,
    businessIds,
    platform: body.platform === 'android' || body.platform === 'web' ? body.platform : 'ios',
    token: String(body.token ?? ''),
    locale: body.locale ? String(body.locale) : 'en',
  })
  if (!res.ok)
    return response.json({ message: res.reason }, 422)
  return response.json({ data: { ok: true, businessIds } })
}

/** `POST /api/push/unregister` - by `deviceId`, or by `token` as the person it is registered to. */
export async function postPushUnregister(request: any) {
  const body = await readJsonBody(request)
  const viewer = await viewerOf(request)
  const userId = viewer?.id ?? null
  const visitor = visitorOf(request)
  const deviceId = await normalizedPushDeviceId(body.deviceId)
  // The phone's own ID needs nobody signed in, and makes no customer of a phone that is leaving.
  const customerId = deviceId ? null : await customerForBuyer(visitor, userId)
  const res = await unregisterPushDevice({
    deviceId,
    userId,
    customerId,
    platform: body.platform === 'android' || body.platform === 'web' ? body.platform : 'ios',
    token: String(body.token ?? ''),
  })
  if (!res.ok)
    return response.json({ message: res.reason }, 422)
  return response.json({ data: { ok: true } })
}

export async function postLoyaltyRedeem(request: any) {
  const blocked = refuseSupportViewWrite(request)
  if (blocked)
    return blocked
  const slug = String(request?.getParam?.('slug') ?? '')
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await redeemLoyaltyCard(slug, buyer)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

/** What the account page shows of the Co-op Pass: what is on sale, and the caller's own pass. */
export async function getMembership(request: RouteRequest<'/membership'>) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const currency = String(request?.query?.currency ?? 'usd')
  return Response.json({ data: await membershipSummary(userId, currency) }, { headers: privateNoStore })
}

export async function postMembershipActivate(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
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
}

export async function postMembershipCancel(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const res = await cancelMembershipPass(userId)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res })
}

export async function referralCode(request: any, currency: string, sendVerification: boolean) {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await getOrCreateReferralCode(buyer, currency)
  if (res.ok)
    return Response.json({ data: res }, { headers: privateNoStore })
  // Asking for a code is when an unverified account learns it needs to be
  // verified, so that is when the link goes out (at most once a minute).
  if (res.code === 'email_unverified' && sendVerification && buyer.userId) {
    const sent = await sendReferralVerification(buyer.userId)
    return Response.json({ message: sent ? t('referrals.verification_sent') : res.reason, code: res.code }, { status: res.status, headers: privateNoStore })
  }
  return Response.json({ message: res.reason, code: res.code }, { status: res.status, headers: privateNoStore })
}

export async function postReferralsRedeem(request: any) {
  const blocked = refuseSupportViewWrite(request)
  if (blocked)
    return blocked
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const res = await redeemReferralCode(String(body.code ?? ''), buyer, Number(body.orderId ?? 0))
  return res.ok
    ? Response.json({ data: res }, { headers: privateNoStore })
    : Response.json({ message: res.reason }, { status: res.status, headers: privateNoStore })
}

export async function postMenuPhotosSubmit(request: any) {
  const blocked = refuseSupportViewWrite(request)
  if (blocked)
    return blocked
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
}

export async function getSaved(request: RouteRequest<'/saved'>) {
  const data = await favoritesFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: privateNoStore })
}

export async function getAddresses(request: RouteRequest<'/addresses'>) {
  const data = await addressesFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: privateNoStore })
}

export async function getAccount(request: RouteRequest<'/account'>) {
  const userId = await signedInUserId(request)

  return response.json({ data: await accountState(userId, visitorOf(request)) })
}

export async function getLoyalty(request: RouteRequest<'/loyalty'>) {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const currency = String(request?.query?.currency ?? 'usd')
  return response.json({ data: await buyerLoyaltyOverview(buyer, currency) })
}

export async function getReferrals(request: RouteRequest<'/referrals'>) {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  return Response.json({ data: await referralOverview(buyer) }, { headers: privateNoStore })
}

export function getReferralCode(request: RouteRequest<'/referrals/code'>) {
  return referralCode(request, String(request?.query?.currency ?? 'usd'), false)
}

export async function postReferralCode(request: RouteRequest<'/referrals/code'>) {
  const body = await readJsonBody(request)
  return referralCode(request, String(body.currency ?? 'usd'), true)
}
