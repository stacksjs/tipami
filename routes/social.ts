import { route } from '@stacksjs/router'
import { getBusinessReviews, postBusinessReviews, postReviewFlag, postReviewHelpful, postReviewPhotos, postReviewRespond } from '../app/Actions/Review/endpoints'
import { deleteCheckin, deleteList, deleteListItem, deletePersonFollow, deleteTasterFollow, getActivity, getBusinessCheckins, getBusinessQuestions, getList, getListsMine, getOgList, getOgPerson, getOgPlace, getPerson, getProfile, getQuestionAnswers, getSocialLists, getSocialNotifications, getSocialPeople, getSocialProof, getSocialTrendingDishes, getTastersFeed, patchList, postAnswerWithdraw, postBusinessCheckins, postBusinessQuestions, postListClone, postListItems, postLists, postPersonFollow, postProfile, postQuestionAnswers, postQuestionWithdraw, postSocialNotificationsRead, postTasterFollow } from '../app/Actions/Social/endpoints'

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
route.post('/reviews/{id}/respond', postReviewRespond).rateLimit(20, 'minute')
route.post('/reviews/{id}/photos', postReviewPhotos).rateLimit(20, 'minute')
route.post('/reviews/{id}/flag', postReviewFlag).rateLimit(20, 'hour')
route.post('/tasters/{id}/follow', postTasterFollow).rateLimit(60, 'minute')
route.delete('/tasters/{id}/follow', deleteTasterFollow).rateLimit(60, 'minute')
route.get('/tasters/feed', getTastersFeed)
route.get('/lists/mine', getListsMine)
route.post('/lists', postLists).rateLimit(20, 'hour')
route.get('/lists/{slug}', getList)
route.post('/lists/{slug}/items', postListItems).rateLimit(60, 'minute')
route.delete('/lists/{slug}/items/{businessSlug}', deleteListItem).rateLimit(60, 'minute')
route.patch('/lists/{slug}', patchList).rateLimit(60, 'minute')
route.delete('/lists/{slug}', deleteList).rateLimit(60, 'minute')
route.post('/lists/{slug}/clone', postListClone).rateLimit(20, 'hour')
route.get('/og/place/{slug}', getOgPlace).rateLimit(30, 'minute')
route.get('/og/list/{slug}', getOgList).rateLimit(30, 'minute')
route.get('/og/person/{handle}', getOgPerson).rateLimit(30, 'minute')
route.get('/social/proof', getSocialProof)
route.get('/social/trending-dishes', getSocialTrendingDishes)
route.get('/social/notifications', getSocialNotifications)
route.post('/social/notifications/read', postSocialNotificationsRead).rateLimit(60, 'minute')

/** `GET` / `POST /api/businesses/{slug}/checkins`: lightweight 1-tap "Ate here" check-ins. */
route.get('/businesses/{slug}/checkins', getBusinessCheckins)

route.post('/businesses/{slug}/checkins', postBusinessCheckins).rateLimit(20, 'hour')
route.delete('/checkins/{id}', deleteCheckin).rateLimit(60, 'minute')
route.get('/activity', getActivity)
route.get('/social/people', getSocialPeople)
route.get('/social/lists', getSocialLists)
route.get('/profile', getProfile)
route.post('/profile', postProfile).rateLimit(60, 'minute')
route.get('/people/{handle}', getPerson)
route.post('/people/{handle}/follow', postPersonFollow).rateLimit(60, 'minute')
route.delete('/people/{handle}/follow', deletePersonFollow).rateLimit(60, 'minute')
route.get('/businesses/{slug}/questions', getBusinessQuestions)
route.post('/businesses/{slug}/questions', postBusinessQuestions).rateLimit(20, 'minute')
route.get('/questions/{id}/answers', getQuestionAnswers)
route.post('/questions/{id}/answers', postQuestionAnswers).rateLimit(20, 'minute')

/** `POST /api/questions/{id}/withdraw` and `POST /api/answers/{id}/withdraw`: the author takes their own down. */
route.post('/questions/{id}/withdraw', postQuestionWithdraw).rateLimit(60, 'minute')

route.post('/answers/{id}/withdraw', postAnswerWithdraw).rateLimit(60, 'minute')
