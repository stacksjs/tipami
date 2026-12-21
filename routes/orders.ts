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

// No limit by address here: a group order is twenty people behind one office
// connection. Each member is paced on their own, in `putGroupLines`.
route.post('/groups/{code}/lines', postGroupLines)

route.post('/groups/{code}/name', postGroupName)

route.post('/groups/{code}/lines/{id}/remove', postGroupLineRemove)

route.post('/groups/{code}/status', postGroupStatus)
route.get('/checkout/attempts/{key}', getCheckoutAttempt)
route.get('/orders/attempts/{key}', getOrdersAttempt)
route.post('/orders/quote', postOrdersQuote).rateLimit(60, 'minute')
route.get('/orders/track/{token}', getOrdersTrack)
route.post('/orders/track/{token}/delivery', postOrdersTrackDelivery)
route.post('/orders/track/{token}/activity', postOrdersTrackActivity).rateLimit(15, 'minute')
route.get('/orders/track/{token}/rating', getOrdersTrackRating)
route.post('/orders/track/{token}/rating', postOrdersTrackRating)
route.get('/orders/track/{token}/messages', getOrdersTrackMessages)
route.post('/orders/track/{token}/messages', postOrdersTrackMessages)
route.post('/orders/track/{token}/photos', postOrdersTrackPhotos)
route.delete('/orders/track/{token}/photos/{uuid}', deleteOrdersTrackPhoto)
route.post('/orders/track/{token}/guide-photo', postOrdersTrackGuidePhoto)
route.get('/orders/photos/{uuid}', getOrdersPhoto)
route.get('/orders/track/{token}/adjustments', getOrdersTrackAdjustments)
route.post('/orders/track/{token}/adjustments/quote', postOrdersTrackAdjustmentsQuote)
route.post('/orders/track/{token}/adjustments', postOrdersTrackAdjustments)
route.post('/orders/track/{token}/adjustments/{id}/pay', postOrdersTrackAdjustmentPay)
route.post('/orders/track/{token}/adjustments/{id}/native', postOrdersTrackAdjustmentNative)
route.post('/orders/track/{token}/adjustments/{id}/confirm', postOrdersTrackAdjustmentConfirm)
route.get('/orders/track/{token}/route', getOrdersTrackRoute).rateLimit(60, 'minute')
route.get('/orders/tracking/events', getOrdersTrackingEvents).rateLimit(30, 'minute')
route.get('/orders/track/{token}/review-code', getOrdersTrackReviewCode)
route.get('/orders/mine', getOrdersMine)

route.get('/orders/reorder-shortcuts', getReorderShortcuts)

route.post('/orders/{id}/reorder', postOrderReorder)
route.post('/orders/{id}/native-sheet', postOrderNativeSheet)
route.get('/orders/{token}/issues', getOrderIssues)
route.post('/orders/{token}/issues', postOrderIssues)
route.post('/orders/{token}/substitutions/{uuid}/respond', postOrderSubstitutionRespond)
route.get('/orders/{token}/kitchen-messages', getOrderKitchenMessages)
route.post('/orders/{token}/kitchen-messages', postOrderKitchenMessages)
route.post('/groups/{code}/split', postGroupSplit)
route.get('/groups/{code}/split', getGroupSplit)
route.get('/groups/{code}/split/mine', getGroupSplitMine)

route.post('/groups/{code}/split/{uuid}/native', postGroupSplitNative).rateLimit(20, 'minute')

route.post('/groups/{code}/split/{uuid}/card', postGroupSplitCard).rateLimit(20, 'minute')
route.post('/groups/{code}/split/place', postGroupSplitPlace).rateLimit(10, 'minute')
route.post('/groups/{code}/split/{uuid}/paid', postGroupSplitPaid).rateLimit(20, 'minute')
route.post('/orders/{id}/bundle', postOrderBundle)
route.post('/orders/{id}/quick-rate', postOrderQuickRate)
