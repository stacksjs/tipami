import { route } from '@stacksjs/router'
import { receiveDinePaymentWebhook } from '../app/Actions/Dine/billing'
import { buyerReservations } from '../app/Actions/Dine/reservations'
import { deleteReservation, getBusinessReservations, getBusinessWaitlist, getDineCheckout, getTableSession, postBusinessReservations, postBusinessWaitlist, postTabBill, postTabBillStatus, postTabShareCheckout } from '../app/Actions/Dine/endpoints'
import { signedInUserId, visitorOf } from '../app/Actions/Request/identity'

/**
 * Dine-in.
 *
 * Table sessions, tabs and their bills, the waitlist and table reservations.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Dine/endpoints.ts.
 */

route.get('/table-sessions/{token}', getTableSession)
route.post('/tabs/{id}/bill', postTabBill)
route.post('/tabs/{id}/bill/status', postTabBillStatus)
route.post('/tabs/{id}/shares/{number}/checkout', postTabShareCheckout)
route.get('/dine-checkout/{reference}', getDineCheckout)
route.post('/dine/billing/webhook', receiveDinePaymentWebhook).skipCsrf()

// ── Live Dine-In Waitlist ──
route.get('/businesses/{slug}/waitlist', getBusinessWaitlist)
route.post('/businesses/{slug}/waitlist', postBusinessWaitlist).rateLimit(10, 'hour')

// ── Dine-out Table Reservations & Dining Metadata ──
route.get('/businesses/{slug}/reservations', getBusinessReservations)
route.post('/businesses/{slug}/reservations', postBusinessReservations).rateLimit(10, 'hour')

route.get('/reservations/mine', async (request: any) => {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  return Response.json({ data: await buyerReservations(buyer) }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.delete('/reservations/{id}', deleteReservation)
