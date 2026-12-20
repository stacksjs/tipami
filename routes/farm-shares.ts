import { route } from '@stacksjs/router'
import { receiveShareBillingWebhook } from '../app/Actions/Csa/billing'
import { membershipsFor } from '../app/Actions/Csa/membership'
import { getCsaCheckout, getCsaPlansForBusiness, postCsaJoin, postCsaMembershipAction, postCsaMineAddress } from '../app/Actions/Csa/endpoints'
import { signedInUserId, visitorOf } from '../app/Actions/Request/identity'

/**
 * Farm shares.
 *
 * Farm share plans, memberships and their billing.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Csa/endpoints.ts.
 */

route.get('/csa/{slug}/plans', getCsaPlansForBusiness)

route.get('/csa/mine', async (request: any) => {
  const data = await membershipsFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/csa/join', postCsaJoin)
route.get('/csa/checkout/{checkoutId}', getCsaCheckout)
route.post('/csa/billing/webhook', receiveShareBillingWebhook).skipCsrf()
route.post('/csa/mine/{id}/address', postCsaMineAddress)
route.post('/csa/{id}/{action}', postCsaMembershipAction)
