import { response, route } from '@stacksjs/router'
import { putGroupLines, readGroupOrder, removeGroupLine, renameGroupMember, startGroupOrder } from '../app/Actions/Order/group'
import { nativeGroupCard } from '../app/Actions/Order/group-split'
import { recentReorderShortcuts } from '../app/Actions/Order/reorder'
import { deleteOrdersTrackPhoto, getOrderIssues, getOrderKitchenMessages, getOrdersAttempt, getOrdersMine, getOrdersPhoto, getOrdersTrack, getOrdersTrackAdjustments, getOrdersTrackMessages, getOrdersTrackRating, getOrdersTrackReviewCode, getOrdersTrackRoute, getOrdersTrackingEvents, postOrderBundle, postOrderIssues, postOrderKitchenMessages, postOrderNativeSheet, postOrderQuickRate, postOrderReorder, postOrderSubstitutionRespond, postOrders, postOrdersQuote, postOrdersTrackActivity, postOrdersTrackAdjustmentConfirm, postOrdersTrackAdjustmentNative, postOrdersTrackAdjustmentPay, postOrdersTrackAdjustments, postOrdersTrackAdjustmentsQuote, postOrdersTrackDelivery, postOrdersTrackGuidePhoto, postOrdersTrackMessages, postOrdersTrackPhotos, postOrdersTrackRating } from '../app/Actions/Order/endpoints'
import { getGroupSplit, getGroupSplitMine, groupReply, groupViewer, postGroupSplit, postGroupSplitCard, postGroupSplitPaid, postGroupSplitPlace, postGroupStatus } from '../app/Actions/Order/group-endpoints'
import { signedInUserId, visitorOf } from '../app/Actions/Request/identity'

/**
 * Orders.
 *
 * Placing and tracking orders, the buyer side of order changes, photos, messages, issues and ratings.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Order/endpoints.ts, app/Actions/Order/group-endpoints.ts.
 */

route.post('/orders', postOrders).rateLimit(30, 'minute')

route.post('/groups', async (request: any) => {
  return groupReply(await startGroupOrder(await groupViewer(request), await request.all()), true)
}).rateLimit(10, 'minute')

route.get('/groups/{code}', async (request: any) => {
  const business = new URL(request.url).searchParams.get('business') ?? ''
  return groupReply(await readGroupOrder(request.getParam('code'), business, await groupViewer(request)))
})

// No limit by address here: a group order is twenty people behind one office
// connection. Each member is paced on their own, in `putGroupLines`.
route.post('/groups/{code}/lines', async (request: any) => {
  return groupReply(await putGroupLines(request.getParam('code'), await groupViewer(request), await request.all()))
})

route.post('/groups/{code}/name', async (request: any) => {
  return groupReply(await renameGroupMember(request.getParam('code'), await groupViewer(request), await request.all()))
})

route.post('/groups/{code}/lines/{id}/remove', async (request: any) => {
  return groupReply(await removeGroupLine(request.getParam('code'), Number(request.getParam('id')), await groupViewer(request)))
})

route.post('/groups/{code}/status', postGroupStatus)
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

// ── 1-Tap Reorder & Native PaymentSheet ──
route.get('/orders/reorder-shortcuts', async (request: any) => {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  return response.json({ data: await recentReorderShortcuts(buyer) })
})

route.post('/orders/{id}/reorder', postOrderReorder)
route.post('/orders/{id}/native-sheet', postOrderNativeSheet)

// ── Self-Serve Partial Refunds & Issue Resolution ──
route.get('/orders/{token}/issues', getOrderIssues)
route.post('/orders/{token}/issues', postOrderIssues)
route.post('/orders/{token}/substitutions/{uuid}/respond', postOrderSubstitutionRespond)
route.get('/orders/{token}/kitchen-messages', getOrderKitchenMessages)
route.post('/orders/{token}/kitchen-messages', postOrderKitchenMessages)

// ── Split-Pay Group Delivery ──
route.post('/groups/{code}/split', postGroupSplit)
route.get('/groups/{code}/split', getGroupSplit)
route.get('/groups/{code}/split/mine', getGroupSplitMine)

route.post('/groups/{code}/split/{uuid}/native', async (request: any) => {
  const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const { status, ...result } = await nativeGroupCard(String(request.getParam('code')), String(request.getParam('uuid')), actor)
  return Response.json(result, { status, headers: { 'Cache-Control': 'private, no-store' } })
}).rateLimit(20, 'minute')

route.post('/groups/{code}/split/{uuid}/card', postGroupSplitCard).rateLimit(20, 'minute')
route.post('/groups/{code}/split/place', postGroupSplitPlace).rateLimit(10, 'minute')
route.post('/groups/{code}/split/{uuid}/paid', postGroupSplitPaid).rateLimit(20, 'minute')
route.post('/orders/{id}/bundle', postOrderBundle)

// ── Inline Quick 5-Star Order Rating ──
route.post('/orders/{id}/quick-rate', postOrderQuickRate)
