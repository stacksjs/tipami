import { route } from '@stacksjs/router'
import { receiveDinePaymentWebhook } from '../app/Actions/Dine/billing'
import { deleteReservation, deleteWaitlistEntry, getBusinessReservations, getBusinessWaitlist, getDineCheckout, getMyReservations, getTableSession, postBusinessReservations, postBusinessWaitlist, postTabBill, postTabBillStatus, postTabShareCheckout } from '../app/Actions/Dine/endpoints'

/**
 * Dine-in.
 *
 * Table sessions, tabs and their bills, the waitlist and table reservations.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Dine/endpoints.ts.
 */

route.get('/table-sessions/{token}', getTableSession)
route.post('/tabs/{id}/bill', postTabBill).rateLimit(300, 'minute')
route.post('/tabs/{id}/bill/status', postTabBillStatus).rateLimit(300, 'minute')
route.post('/tabs/{id}/shares/{number}/checkout', postTabShareCheckout).rateLimit(300, 'minute')
route.get('/dine-checkout/{reference}', getDineCheckout)
route.post('/dine/billing/webhook', receiveDinePaymentWebhook).skipCsrf()
route.get('/businesses/{slug}/waitlist', getBusinessWaitlist)
route.post('/businesses/{slug}/waitlist', postBusinessWaitlist).rateLimit(10, 'hour')
route.delete('/waitlist/{uuid}', deleteWaitlistEntry).rateLimit(60, 'minute')
route.get('/businesses/{slug}/reservations', getBusinessReservations)
route.post('/businesses/{slug}/reservations', postBusinessReservations).rateLimit(10, 'hour')

route.get('/reservations/mine', getMyReservations)

route.delete('/reservations/{id}', deleteReservation).rateLimit(60, 'minute')
