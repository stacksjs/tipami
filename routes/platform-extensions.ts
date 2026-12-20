import { response, route } from '@stacksjs/router'
import { businessesFor, can, teamRoleCan } from '../app/Actions/Account/access'
import { currentLocale, t } from '../app/Actions/Locale/translate'
import { submitMenuPhotoReward } from '../app/Actions/Media/dish-photo-rewards'
import { activateMembershipPass, cancelMembershipPass, confirmMembershipCheckout } from '../app/Actions/Loyalty/membership-pass'
import { buyerLoyaltyOverview, getOrCreateReferralCode, redeemLoyaltyCard, redeemReferralCode, referralOverview, sendReferralVerification } from '../app/Actions/Loyalty/rewards'
import { getMarketplaceConfig } from '../app/Actions/Config/marketplace'
import { registerPushDevice, unregisterPushDevice } from '../app/Actions/Notify/dispatch'
import { customerForBuyer } from '../app/Actions/Visitor/identity'
import { readJsonBody } from '../app/Actions/Request/body'
import { signedInUserId, viewerOf, visitorOf } from '../app/Actions/Request/identity'
import { privateNoStore, refuse } from '../app/Actions/Request/replies'

export function registerPlatformExtensionRoutes(): void {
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

  route.get('/referrals', async (request: any) => {
    const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
    return Response.json({ data: await referralOverview(buyer) }, { headers: privateNoStore })
  })

  async function referralCode(request: any, currency: string, sendVerification: boolean) {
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
      ? Response.json({ data: res }, { headers: privateNoStore })
      : Response.json({ message: res.reason }, { status: res.status, headers: privateNoStore })
  }).rateLimit(15, 'minute')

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
}
