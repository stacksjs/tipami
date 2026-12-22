import { route } from '@stacksjs/router'
import { deleteOrdersTrackPhoto, getCheckoutAttempt, getOrderIssues, getOrderKitchenMessages, getOrdersAttempt, getOrdersMine, getOrdersPhoto, getOrdersTrack, getOrdersTrackAdjustments, getOrdersTrackingEvents, getOrdersTrackMessages, getOrdersTrackRating, getOrdersTrackReviewCode, getOrdersTrackRoute, getReorderShortcuts, postOrderBundle, postOrderIssues, postOrderKitchenMessages, postOrderNativeSheet, postOrderQuickRate, postOrderReorder, postOrders, postOrdersQuote, postOrdersTrackActivity, postOrdersTrackAdjustmentConfirm, postOrdersTrackAdjustmentNative, postOrdersTrackAdjustmentPay, postOrdersTrackAdjustments, postOrdersTrackAdjustmentsQuote, postOrdersTrackDelivery, postOrdersTrackGuidePhoto, postOrdersTrackMessages, postOrdersTrackPhotos, postOrdersTrackRating, postOrderSubstitutionRespond } from '../app/Actions/Order/endpoints'
import { getGroup, getGroupSplit, getGroupSplitMine, postGroupLineRemove, postGroupLines, postGroupName, postGroups, postGroupSplit, postGroupSplitCard, postGroupSplitNative, postGroupSplitPaid, postGroupSplitPlace, postGroupStatus } from '../app/Actions/Order/group-endpoints'

/**
 * Orders.
 *
 * Placing and tracking orders, the buyer side of order changes, photos, messages, issues and ratings.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Order/endpoints.ts, app/Actions/Order/group-endpoints.ts.
 */

route.post('/orders', postOrders).rateLimit(30, 'minute')

route.post('/groups', postGroups).rateLimit(10, 'minute')

route.get('/groups/{code}', getGroup)

// A high limit here: a group order is twenty people behind one office
// connection. Each member is paced on their own, in `putGroupLines`.
route.post('/groups/{code}/lines', postGroupLines).rateLimit(300, 'minute')

route.post('/groups/{code}/name', postGroupName).rateLimit(300, 'minute')

route.post('/groups/{code}/lines/{id}/remove', postGroupLineRemove).rateLimit(300, 'minute')

route.post('/groups/{code}/status', postGroupStatus).rateLimit(300, 'minute')
route.get('/checkout/attempts/{key}', getCheckoutAttempt)
route.get('/orders/attempts/{key}', getOrdersAttempt)
route.post('/orders/quote', postOrdersQuote).rateLimit(60, 'minute')
route.get('/orders/track/{token}', getOrdersTrack)
route.post('/orders/track/{token}/delivery', postOrdersTrackDelivery).rateLimit(20, 'minute')
route.post('/orders/track/{token}/activity', postOrdersTrackActivity).rateLimit(15, 'minute')
route.get('/orders/track/{token}/rating', getOrdersTrackRating)
route.post('/orders/track/{token}/rating', postOrdersTrackRating).rateLimit(20, 'minute')
route.get('/orders/track/{token}/messages', getOrdersTrackMessages)
route.post('/orders/track/{token}/messages', postOrdersTrackMessages).rateLimit(20, 'minute')
route.post('/orders/track/{token}/photos', postOrdersTrackPhotos).rateLimit(20, 'minute')
route.delete('/orders/track/{token}/photos/{uuid}', deleteOrdersTrackPhoto).rateLimit(20, 'minute')
route.post('/orders/track/{token}/guide-photo', postOrdersTrackGuidePhoto).rateLimit(20, 'minute')
route.get('/orders/photos/{uuid}', getOrdersPhoto)
route.get('/orders/track/{token}/adjustments', getOrdersTrackAdjustments)
route.post('/orders/track/{token}/adjustments/quote', postOrdersTrackAdjustmentsQuote).rateLimit(60, 'minute')
route.post('/orders/track/{token}/adjustments', postOrdersTrackAdjustments).rateLimit(60, 'minute')
route.post('/orders/track/{token}/adjustments/{id}/pay', postOrdersTrackAdjustmentPay).rateLimit(60, 'minute')
route.post('/orders/track/{token}/adjustments/{id}/native', postOrdersTrackAdjustmentNative).rateLimit(60, 'minute')
route.post('/orders/track/{token}/adjustments/{id}/confirm', postOrdersTrackAdjustmentConfirm).rateLimit(60, 'minute')
route.get('/orders/track/{token}/route', getOrdersTrackRoute).rateLimit(60, 'minute')
route.get('/orders/tracking/events', getOrdersTrackingEvents).rateLimit(30, 'minute')
route.get('/orders/track/{token}/review-code', getOrdersTrackReviewCode)
route.get('/orders/mine', getOrdersMine)

route.get('/orders/reorder-shortcuts', getReorderShortcuts)

route.post('/orders/{id}/reorder', postOrderReorder).rateLimit(20, 'minute')
route.post('/orders/{id}/native-sheet', postOrderNativeSheet).rateLimit(30, 'minute')
route.get('/orders/{token}/issues', getOrderIssues)
route.post('/orders/{token}/issues', postOrderIssues).rateLimit(20, 'minute')
route.post('/orders/{token}/substitutions/{uuid}/respond', postOrderSubstitutionRespond).rateLimit(20, 'minute')
route.get('/orders/{token}/kitchen-messages', getOrderKitchenMessages)
route.post('/orders/{token}/kitchen-messages', postOrderKitchenMessages).rateLimit(20, 'minute')
route.post('/groups/{code}/split', postGroupSplit).rateLimit(300, 'minute')
route.get('/groups/{code}/split', getGroupSplit)
route.get('/groups/{code}/split/mine', getGroupSplitMine)

route.post('/groups/{code}/split/{uuid}/native', postGroupSplitNative).rateLimit(20, 'minute')

route.post('/groups/{code}/split/{uuid}/card', postGroupSplitCard).rateLimit(20, 'minute')
route.post('/groups/{code}/split/place', postGroupSplitPlace).rateLimit(10, 'minute')
route.post('/groups/{code}/split/{uuid}/paid', postGroupSplitPaid).rateLimit(20, 'minute')
route.post('/orders/{id}/bundle', postOrderBundle).rateLimit(20, 'minute')
route.post('/orders/{id}/quick-rate', postOrderQuickRate).rateLimit(20, 'minute')
