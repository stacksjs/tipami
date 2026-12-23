import type { RouteRequest } from '../Request/route-request'
import { response } from '@stacksjs/router'
import { regionBySlug } from '../Business/regions'
import { renderListOgCard, renderPersonOgCard, renderPlaceOgCard } from '../Media/og-card'
import { addBusinessToList, cloneCuratedList, createCuratedList, deleteCuratedList, followTaster, followedTasterRecommendations, publicCuratedList, removeBusinessFromList, unfollowTaster, updateCuratedList, userCuratedLists } from './lists'
import { recentActivity } from './activity'
import { createPlaceCheckin, placeCheckinsFor, removePlaceCheckin } from './checkins'
import { answerQuestion, answersFor, askQuestion, placeIdBySlug, questionsFor, withdraw } from './community'
import { featuredCuratedLists, featuredTasters, followedProofForBusinesses, trendingDishes } from './discovery'
import { markSocialNotificationsRead, socialNotificationsFor } from './notifications'
import { ensureProfile, profileByHandle, publicProfile, updateProfile } from './profile'
import { readJsonBody } from '../Request/body'
import { signedInUserId, visitorOf } from '../Request/identity'
import { t } from '../Locale/translate'
import { errorReply, privateNoStore, refuse } from '../Request/replies'

export async function postTasterFollow(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const targetId = Number(request?.getParam?.('id') ?? 0)
  const res = await followTaster(userId, targetId)
  if (!res.ok)
    return response.json({ message: res.reason }, 422)
  return response.json({ data: res })
}

export async function deleteTasterFollow(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const targetId = Number(request?.getParam?.('id') ?? 0)
  return response.json({ data: await unfollowTaster(userId, targetId) })
}

export async function getTastersFeed(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  return response.json({ data: await followedTasterRecommendations(userId) })
}

export async function getListsMine(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  return Response.json({ data: await userCuratedLists(userId) }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postLists(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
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
}

export async function getList(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const userId = await signedInUserId(request)
  const list = await publicCuratedList(slug, userId)
  const headers = { 'Cache-Control': 'private, no-store' }
  return list
    ? Response.json({ data: list }, { headers })
    : errorReply(404, 'list_not_found', t('replies.list_not_found'), { headers })
}

export async function postListItems(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const slug = String(request?.getParam?.('slug') ?? '')
  const body = await readJsonBody(request)
  const res = await addBusinessToList(userId, slug, String(body.businessSlug ?? ''), {
    note: body.note ? String(body.note) : undefined,
    recommendedDish: body.recommendedDish ? String(body.recommendedDish) : undefined,
  })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.list })
}

export async function deleteListItem(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const slug = String(request?.getParam?.('slug') ?? '')
  const businessSlug = String(request?.getParam?.('businessSlug') ?? '')
  const res = await removeBusinessFromList(userId, slug, businessSlug)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.list })
}

export async function patchList(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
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
}

export async function deleteList(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const slug = String(request?.getParam?.('slug') ?? '')
  const res = await deleteCuratedList(userId, slug)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: { deleted: true } })
}

export async function postListClone(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const slug = String(request?.getParam?.('slug') ?? '')
  const res = await cloneCuratedList(userId, slug)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.list }, 201)
}

// ── Activity, social discovery, notifications, check-ins, typeahead, and dynamic OG cards ──

/** `GET /api/og/place/{slug}.jpg`, `/api/og/list/{slug}.jpg`, `/api/og/person/{handle}.jpg` */
const ogHeaders = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=600, stale-while-revalidate=3600' }

export async function getOgPlace(request: any) {
  const raw = String(request?.getParam?.('slug') ?? '').replace(/\.jpg$/i, '')
  const bytes = raw ? await renderPlaceOgCard(raw) : null
  if (!bytes)
    return errorReply(404, 'not_found', t('replies.not_found'))
  return new Response(Buffer.from(bytes), { status: 200, headers: ogHeaders })
}

export async function getOgList(request: any) {
  const raw = String(request?.getParam?.('slug') ?? '').replace(/\.jpg$/i, '')
  const bytes = raw ? await renderListOgCard(raw) : null
  if (!bytes)
    return errorReply(404, 'not_found', t('replies.not_found'))
  return new Response(Buffer.from(bytes), { status: 200, headers: ogHeaders })
}

export async function getOgPerson(request: any) {
  const raw = String(request?.getParam?.('handle') ?? '').replace(/\.jpg$/i, '')
  const bytes = raw ? await renderPersonOgCard(raw) : null
  if (!bytes)
    return errorReply(404, 'not_found', t('replies.not_found'))
  return new Response(Buffer.from(bytes), { status: 200, headers: ogHeaders })
}

/** `GET /api/social/proof?slugs=a,b,c`: followed tasters who loved each place. */
export async function getSocialProof(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return response.json({ data: {} })
  const rawSlugs = request?.query?.slugs ? String(request.query.slugs).split(',').map((s: string) => s.trim()).filter(Boolean) : undefined
  return response.json({ data: await followedProofForBusinesses(userId, rawSlugs) })
}

/** `GET /api/social/trending-dishes?market=&limit=`: top trending dishes across local partner menus. */
export async function getSocialTrendingDishes(request: any) {
  return Response.json({
    data: await trendingDishes({
      market: request?.query?.market ? String(request.query.market) : undefined,
      limit: Number(request?.query?.limit ?? 6),
    }),
  }, { headers: { 'Cache-Control': 'public, max-age=30, stale-while-revalidate=60' } })
}

/** `GET /api/social/notifications` & `POST /api/social/notifications/read`: derived social inbox. */
export async function getSocialNotifications(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return response.json({ data: { items: [], unreadCount: 0, lastReadAt: null } })
  return response.json({ data: await socialNotificationsFor(userId, Number(request?.query?.limit ?? 20)) })
}

export async function postSocialNotificationsRead(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  return response.json({ data: await markSocialNotificationsRead(userId) })
}

export async function postBusinessCheckins(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const slug = String(request?.getParam?.('slug') ?? '')
  const body = await readJsonBody(request)
  const res = await createPlaceCheckin(userId, slug, {
    dishName: body.dishName ? String(body.dishName) : undefined,
    note: body.note ? String(body.note) : undefined,
  })
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.checkin }, 201)
}

/** `GET /api/activity?region=&market=&type=&scope=&offset=&limit=`: what people have been doing, newest first. */
export async function getActivity(request: any) {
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
}

/** `GET /api/social/people?region=&market=&q=&limit=`: active public local tasters to discover and follow. */
export async function getSocialPeople(request: any) {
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
}

/** `GET /api/social/lists?region=&market=&limit=`: featured public neighborhood food lists. */
export async function getSocialLists(request: any) {
  const region = regionBySlug(request?.query?.region)
  return response.json({
    data: await featuredCuratedLists({
      region,
      market: request?.query?.market ? String(request.query.market) : undefined,
      limit: Number(request?.query?.limit ?? 6),
    }),
  })
}

/** `GET /api/profile`: the signed-in person's own profile, made on first use. */
export async function getProfile(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const profile = await ensureProfile(userId)
  if (!profile)
    return refuse(null)
  return response.json({ data: await publicProfile(profile.handle, userId) })
}

/** `POST /api/profile`: the line about you, your city, and who may see what. */
export async function postProfile(request: any) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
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
}

/** `GET /api/people/{handle}`: a profile and the first page of its timeline. A closed one is a 404, like a missing one. */
export async function getPerson(request: any) {
  const handle = String(request?.getParam?.('handle') ?? '')
  const viewerId = await signedInUserId(request)
  const profile = await publicProfile(handle, viewerId)
  if (!profile)
    return errorReply(404, 'profile_not_found', t('replies.profile_not_found'))
  const owner = await profileByHandle(handle)
  const timeline = await recentActivity({
    authorUserId: owner!.userId,
    viewerUserId: viewerId,
    viewerVisitorToken: visitorOf(request) || undefined,
    offset: Number(request?.query?.offset ?? 0),
    limit: Number(request?.query?.limit ?? 10),
  })
  return response.json({ data: { profile, timeline } })
}

/** `POST` and `DELETE /api/people/{handle}/follow`. */
export async function followByHandle(request: any, follow: boolean) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  const target = await profileByHandle(String(request?.getParam?.('handle') ?? ''))
  if (!target || (!target.isPublic && target.userId !== userId))
    return errorReply(404, 'profile_not_found', t('replies.profile_not_found'))
  if (!follow)
    return response.json({ data: await unfollowTaster(userId, target.userId) })
  const result = await followTaster(userId, target.userId)
  if (!result.ok)
    return response.json({ message: result.reason }, 422)
  return response.json({ data: result })
}

/** `GET /api/businesses/{slug}/questions?offset=&limit=`: questions about a place, each with its first answers. Public. */
export async function getBusinessQuestions(request: any) {
  const placeId = await placeIdBySlug(String(request?.getParam?.('slug') ?? ''))
  if (!placeId)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))
  return Response.json({
    data: await questionsFor(placeId, {
      viewerUserId: await signedInUserId(request),
      offset: Number(request?.query?.offset ?? 0),
      limit: Number(request?.query?.limit ?? 5),
    }),
  }, { headers: privateNoStore })
}

/** `POST /api/businesses/{slug}/questions` `{ body }`. */
export async function postBusinessQuestions(request: any) {
  const body = await readJsonBody(request)
  const result = await askQuestion(await signedInUserId(request), String(request?.getParam?.('slug') ?? ''), body.body)
  if (!result.ok)
    return response.json({ message: result.reason }, result.status)
  return response.json({ data: { id: result.id } }, 201)
}

/** `GET /api/questions/{id}/answers?offset=&limit=`: answers to one question. */
export async function getQuestionAnswers(request: any) {
  const questionId = Number(request?.getParam?.('id') ?? 0)
  const viewerUserId = await signedInUserId(request)
  const data = await answersFor(questionId, viewerUserId, {
    offset: Number(request?.query?.offset ?? 0),
    limit: Number(request?.query?.limit ?? 100),
  })
  return Response.json({ data }, { headers: privateNoStore })
}

/** `POST /api/questions/{id}/answers` `{ body }`. */
export async function postQuestionAnswers(request: any) {
  const body = await readJsonBody(request)
  const result = await answerQuestion(await signedInUserId(request), Number(request?.getParam?.('id') ?? 0), body.body)
  if (!result.ok)
    return response.json({ message: result.reason }, result.status)
  return response.json({ data: { id: result.id, fromBusiness: result.fromBusiness } }, 201)
}

export async function getBusinessCheckins(request: RouteRequest<'/businesses/{slug}/checkins'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await signedInUserId(request)
  return Response.json({ data: await placeCheckinsFor(slug, Number(request?.query?.limit ?? 10), viewer) }, { headers: privateNoStore })
}

export async function deleteCheckin(request: RouteRequest<'/checkins/{id}'>) {
  const userId = await signedInUserId(request)
  if (!userId)
    return refuse(null)
  if (!await removePlaceCheckin(userId, Number(request?.getParam?.('id') ?? 0)))
    return errorReply(404, 'not_found', t('replies.not_found'))
  return response.json({ data: { ok: true } })
}

export function postPersonFollow(request: RouteRequest<'/people/{handle}/follow'>) {
  return followByHandle(request, true)
}

export function deletePersonFollow(request: RouteRequest<'/people/{handle}/follow'>) {
  return followByHandle(request, false)
}

export async function postQuestionWithdraw(request: RouteRequest<'/questions/{id}/withdraw'>) {
  const result = await withdraw(await signedInUserId(request), 'question', Number(request?.getParam?.('id') ?? 0))
  return result.ok ? response.json({ data: result }) : errorReply(404, 'withdraw_not_yours', t('replies.withdraw_not_yours'))
}

export async function postAnswerWithdraw(request: RouteRequest<'/answers/{id}/withdraw'>) {
  const result = await withdraw(await signedInUserId(request), 'answer', Number(request?.getParam?.('id') ?? 0))
  return result.ok ? response.json({ data: result }) : errorReply(404, 'withdraw_not_yours', t('replies.withdraw_not_yours'))
}
