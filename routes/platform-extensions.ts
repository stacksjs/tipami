import { response, route } from '@stacksjs/router'
import { businessesFor, can, teamRoleCan } from '../app/Actions/Account/access'
import { currentLocale, t } from '../app/Actions/Locale/translate'
import { regionBySlug } from '../app/Actions/Business/regions'
import { submitMenuPhotoReward } from '../app/Actions/Media/dish-photo-rewards'
import { activateMembershipPass, cancelMembershipPass, confirmMembershipCheckout } from '../app/Actions/Loyalty/membership-pass'
import { buyerLoyaltyOverview, getOrCreateReferralCode, redeemLoyaltyCard, redeemReferralCode, referralOverview, sendReferralVerification } from '../app/Actions/Loyalty/rewards'
import { renderListOgCard, renderPersonOgCard, renderPlaceOgCard } from '../app/Actions/Media/og-card'
import { uploadReviewPhoto } from '../app/Actions/Media/photos'
import { getMarketplaceConfig } from '../app/Actions/Config/marketplace'
import { registerPushDevice, unregisterPushDevice } from '../app/Actions/Notify/dispatch'
import { flagReview } from '../app/Actions/Review/moderation'
import { addBusinessToList, cloneCuratedList, createCuratedList, deleteCuratedList, followTaster, followedTasterRecommendations, publicCuratedList, removeBusinessFromList, unfollowTaster, updateCuratedList, userCuratedLists } from '../app/Actions/Social/lists'
import { recentActivity } from '../app/Actions/Social/activity'
import { createPlaceCheckin, placeCheckinsFor } from '../app/Actions/Social/checkins'
import { answerQuestion, answersFor, askQuestion, placeIdBySlug, questionsFor, withdraw } from '../app/Actions/Social/community'
import { featuredCuratedLists, featuredTasters, followedProofForBusinesses, trendingDishes } from '../app/Actions/Social/discovery'
import { markSocialNotificationsRead, socialNotificationsFor } from '../app/Actions/Social/notifications'
import { ensureProfile, profileByHandle, publicProfile, updateProfile } from '../app/Actions/Social/profile'
import { customerForBuyer } from '../app/Actions/Visitor/identity'
import { readJsonBody, readUploadBytes } from '../app/Actions/Request/body'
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
    }, { headers: privateNoStore })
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
    return Response.json({ data }, { headers: privateNoStore })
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
