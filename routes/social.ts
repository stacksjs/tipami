import { response, route } from '@stacksjs/router'
import { placeCheckinsFor } from '../app/Actions/Social/checkins'
import { withdraw } from '../app/Actions/Social/community'
import { signedInUserId } from '../app/Actions/Request/identity'
import { errorReply } from '../app/Actions/Request/replies'
import { t } from '../app/Actions/Locale/translate'
import { getBusinessReviews, postBusinessReviews, postReviewFlag, postReviewHelpful, postReviewPhotos, postReviewRespond } from '../app/Actions/Review/endpoints'
import { deleteList, deleteListItem, deleteTasterFollow, followByHandle, getActivity, getBusinessQuestions, getList, getListsMine, getOgList, getOgPerson, getOgPlace, getPerson, getProfile, getQuestionAnswers, getSocialLists, getSocialNotifications, getSocialPeople, getSocialProof, getSocialTrendingDishes, getTastersFeed, patchList, postBusinessCheckins, postBusinessQuestions, postListClone, postListItems, postLists, postProfile, postQuestionAnswers, postSocialNotificationsRead, postTasterFollow } from '../app/Actions/Social/endpoints'

/**
 * Community.
 *
 * Reviews, tasters and lists, activity, profiles, questions, check-ins and share cards.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Social/endpoints.ts, app/Actions/Review/endpoints.ts.
 */

route.get('/businesses/{slug}/reviews', getBusinessReviews)
route.post('/businesses/{slug}/reviews', postBusinessReviews).rateLimit(10, 'hour')
route.post('/reviews/{id}/helpful', postReviewHelpful).rateLimit(30, 'minute')
route.post('/reviews/{id}/respond', postReviewRespond)
route.post('/reviews/{id}/photos', postReviewPhotos)
route.post('/reviews/{id}/flag', postReviewFlag).rateLimit(20, 'hour')
route.post('/tasters/{id}/follow', postTasterFollow)
route.delete('/tasters/{id}/follow', deleteTasterFollow)
route.get('/tasters/feed', getTastersFeed)
route.get('/lists/mine', getListsMine)
route.post('/lists', postLists)
route.get('/lists/{slug}', getList)
route.post('/lists/{slug}/items', postListItems)
route.delete('/lists/{slug}/items/{businessSlug}', deleteListItem)
route.patch('/lists/{slug}', patchList)
route.delete('/lists/{slug}', deleteList)
route.post('/lists/{slug}/clone', postListClone)
route.get('/og/place/{slug}', getOgPlace).rateLimit(30, 'minute')
route.get('/og/list/{slug}', getOgList).rateLimit(30, 'minute')
route.get('/og/person/{handle}', getOgPerson).rateLimit(30, 'minute')
route.get('/social/proof', getSocialProof)
route.get('/social/trending-dishes', getSocialTrendingDishes)
route.get('/social/notifications', getSocialNotifications)
route.post('/social/notifications/read', postSocialNotificationsRead)

/** `GET` / `POST /api/businesses/{slug}/checkins`: lightweight 1-tap "Ate here" check-ins. */
route.get('/businesses/{slug}/checkins', async (request: any) => {
  const slug = String(request?.getParam?.('slug') ?? '')
  return response.json({ data: await placeCheckinsFor(slug, Number(request?.query?.limit ?? 10)) })
})

route.post('/businesses/{slug}/checkins', postBusinessCheckins)
route.get('/activity', getActivity)
route.get('/social/people', getSocialPeople)
route.get('/social/lists', getSocialLists)
route.get('/profile', getProfile)
route.post('/profile', postProfile)
route.get('/people/{handle}', getPerson)
route.post('/people/{handle}/follow', (request: any) => followByHandle(request, true))
route.delete('/people/{handle}/follow', (request: any) => followByHandle(request, false))
route.get('/businesses/{slug}/questions', getBusinessQuestions)
route.post('/businesses/{slug}/questions', postBusinessQuestions)
route.get('/questions/{id}/answers', getQuestionAnswers)
route.post('/questions/{id}/answers', postQuestionAnswers)

/** `POST /api/questions/{id}/withdraw` and `POST /api/answers/{id}/withdraw`: the author takes their own down. */
route.post('/questions/{id}/withdraw', async (request: any) => {
  const result = await withdraw(await signedInUserId(request), 'question', Number(request?.getParam?.('id') ?? 0))
  return result.ok ? response.json({ data: result }) : errorReply(404, 'withdraw_not_yours', t('replies.withdraw_not_yours'))
})

route.post('/answers/{id}/withdraw', async (request: any) => {
  const result = await withdraw(await signedInUserId(request), 'answer', Number(request?.getParam?.('id') ?? 0))
  return result.ok ? response.json({ data: result }) : errorReply(404, 'withdraw_not_yours', t('replies.withdraw_not_yours'))
})
