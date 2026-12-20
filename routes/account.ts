import { response, route } from '@stacksjs/router'
import { accountState } from '../app/Actions/Account/session'
import { addressesFor } from '../app/Actions/Customer/addresses'
import { favoritesFor } from '../app/Actions/Favorite/favorites'
import { buyerLoyaltyOverview, referralOverview } from '../app/Actions/Loyalty/rewards'
import { getMe, postAccountLink, postAddressRemove, postAddresses, postAddressesConfirm, postBusinessSave, postLoyaltyRedeem, postMembershipActivate, postMembershipCancel, postMenuPhotosSubmit, postPushRegister, postPushUnregister, postReferralsRedeem, postSubscribe, referralCode } from '../app/Actions/Account/endpoints'
import { readJsonBody } from '../app/Actions/Request/body'
import { signedInUserId, visitorOf } from '../app/Actions/Request/identity'
import { privateNoStore } from '../app/Actions/Request/replies'

/**
 * Accounts.
 *
 * The signed-in account, saved addresses and places, push devices, loyalty, the co-op pass and referrals.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Account/endpoints.ts.
 */

/** `GET /api/saved` and `POST /api/businesses/{slug}/save` */
route.get('/saved', async (request: any) => {
  const data = await favoritesFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/businesses/{slug}/save', postBusinessSave)
route.post('/subscribe', postSubscribe).rateLimit(10, 'minute')

/** `GET /api/addresses`, `POST /api/addresses`, `POST /api/addresses/{id}/remove` */
route.get('/addresses', async (request: any) => {
  const data = await addressesFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
})

route.post('/addresses/confirm', postAddressesConfirm).middleware('throttle:20,1')
route.post('/addresses', postAddresses)
route.post('/addresses/{id}/remove', postAddressRemove)

/**
 * Accounts.
 *
 * Optional by design: everything here works from a browser token, and an
 * account exists so the same list appears on a second device. The framework's
 * own `/login` and `/register` handle credentials; these two cover what this
 * app adds on top.
 */
route.get('/account', async (request: any) => {
  const userId = await signedInUserId(request)

  return response.json({ data: await accountState(userId, visitorOf(request)) })
})

route.get('/me', getMe)
route.post('/account/link', postAccountLink)

// ── Push notification device registration ──
route.post('/push/register', postPushRegister).rateLimit(20, 'minute')
route.post('/push/unregister', postPushUnregister).rateLimit(20, 'minute')

route.get('/loyalty', async (request: any) => {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const currency = String(request?.query?.currency ?? 'usd')
  return response.json({ data: await buyerLoyaltyOverview(buyer, currency) })
})

route.post('/loyalty/{slug}/redeem', postLoyaltyRedeem)
route.post('/membership/activate', postMembershipActivate).rateLimit(10, 'minute')
route.post('/membership/cancel', postMembershipCancel).rateLimit(10, 'minute')

route.get('/referrals', async (request: any) => {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  return Response.json({ data: await referralOverview(buyer) }, { headers: privateNoStore })
})

route.get('/referrals/code', (request: any) => referralCode(request, String(request?.query?.currency ?? 'usd'), false))

route.post('/referrals/code', async (request: any) => {
  const body = await readJsonBody(request)
  return referralCode(request, String(body.currency ?? 'usd'), true)
}).rateLimit(10, 'minute')

route.post('/referrals/redeem', postReferralsRedeem).rateLimit(15, 'minute')

// ── Menu Dish Photo Cashback Reward Submission ──
route.post('/menu-photos/submit', postMenuPhotosSubmit)
