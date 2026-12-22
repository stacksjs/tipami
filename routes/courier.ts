import { route } from '@stacksjs/router'
import { getCourierConnect, getCourierConsole, getCourierOfferNotifications, getCourierOrderMessages, getCouriersList, postCourierConnect, postCourierInvitationAccept, postCourierInvitationPreview, postCourierOfferNotifications, postCourierOfferNotificationsUnsubscribe, postCourierOrderMessages, postCourierPing, postCourierPings, postCourierShift, postCourierStopAction, postCourierStopPhoto, postCourierVehicle, postDeliveryOfferRespond, postOfferDeviceRevoke } from '../app/Actions/Courier/endpoints'

/**
 * Couriers.
 *
 * The courier console, stops, offers, location pings, offer alerts, Stripe Connect onboarding and invitations.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Courier/endpoints.ts.
 */

route.get('/couriers-list', getCouriersList)
route.get('/courier/{id}/console', getCourierConsole)
route.post('/courier/{id}/vehicle', postCourierVehicle).rateLimit(120, 'minute')
route.post('/courier/{id}/stops/{stopId}/photo', postCourierStopPhoto).rateLimit(20, 'minute')
route.get('/courier/{id}/orders/{orderId}/messages', getCourierOrderMessages)
route.post('/courier/{id}/orders/{orderId}/messages', postCourierOrderMessages).rateLimit(120, 'minute')
route.post('/courier/{id}/shift', postCourierShift).rateLimit(120, 'minute')
route.post('/delivery-offers/{id}/respond', postDeliveryOfferRespond).rateLimit(120, 'minute')
route.post('/courier/stops/{id}/{action}', postCourierStopAction).rateLimit(30, 'minute')
route.post('/courier-invitation/preview', postCourierInvitationPreview).rateLimit(20, 'minute')
route.post('/courier-invitation/accept', postCourierInvitationAccept).rateLimit(20, 'minute')
route.post('/courier/{id}/ping', postCourierPing).rateLimit(120, 'minute')
route.post('/courier/{id}/pings', postCourierPings).rateLimit(120, 'minute')
route.get('/courier/{id}/offer-notifications', getCourierOfferNotifications)
route.post('/courier/{id}/offer-notifications', postCourierOfferNotifications).rateLimit(120, 'minute')
route.post('/courier/{id}/offer-notifications/unsubscribe', postCourierOfferNotificationsUnsubscribe).rateLimit(120, 'minute')
route.post('/offer-devices/{deviceId}/revoke', postOfferDeviceRevoke).rateLimit(20, 'minute')
route.get('/courier/{id}/connect', getCourierConnect)
route.post('/courier/{id}/connect', postCourierConnect).rateLimit(120, 'minute')
