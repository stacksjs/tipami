import { route } from '@stacksjs/router'
import { receiveShareBillingWebhook } from '../app/Actions/Csa/billing'
import { getCsaCheckout, getCsaPlansForBusiness, getMyMemberships, postCsaJoin, postCsaMembershipAction, postCsaMineAddress } from '../app/Actions/Csa/endpoints'

/**
 * Farm shares.
 *
 * Farm share plans, memberships and their billing.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Csa/endpoints.ts.
 */

route.get('/csa/{slug}/plans', getCsaPlansForBusiness)

route.get('/csa/mine', getMyMemberships)

route.post('/csa/join', postCsaJoin).rateLimit(10, 'minute')
route.get('/csa/checkout/{checkoutId}', getCsaCheckout)
route.post('/csa/billing/webhook', receiveShareBillingWebhook).skipCsrf()
route.post('/csa/mine/{id}/address', postCsaMineAddress).rateLimit(30, 'minute')
route.post('/csa/{id}/{action}', postCsaMembershipAction).rateLimit(30, 'minute')
