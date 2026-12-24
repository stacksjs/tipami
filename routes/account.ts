import { route } from '@stacksjs/router'
import { getAccount, getAddresses, getLoyalty, getMe, getMembership, getReferralCode, getReferrals, getSaved, postAccountLink, postAddresses, postAddressesConfirm, postAddressRemove, postBusinessSave, postLoyaltyRedeem, postMembershipActivate, postMembershipCancel, postMenuPhotosSubmit, postPushRegister, postPushUnregister, postReferralCode, postReferralsRedeem, postSubscribe } from '../app/Actions/Account/endpoints'

/**
 * Accounts.
 *
 * The signed-in account, saved addresses and places, push devices, loyalty, the co-op pass and referrals.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Account/endpoints.ts.
 */

/** `GET /api/saved` and `POST /api/businesses/{slug}/save` */
route.get('/saved', getSaved)

route.post('/businesses/{slug}/save', postBusinessSave).rateLimit(60, 'minute')
route.post('/subscribe', postSubscribe).rateLimit(10, 'minute')

/** `GET /api/addresses`, `POST /api/addresses`, `POST /api/addresses/{id}/remove` */
route.get('/addresses', getAddresses)

route.post('/addresses/confirm', postAddressesConfirm).middleware('throttle:20,1')
route.post('/addresses', postAddresses).rateLimit(60, 'minute')
route.post('/addresses/{id}/remove', postAddressRemove).rateLimit(60, 'minute')

/**
 * Accounts.
 *
 * Optional by design: everything here works from a browser token, and an
 * account exists so the same list appears on a second device. The framework's
 * own `/login` and `/register` handle credentials; these two cover what this
 * app adds on top.
 */
route.get('/account', getAccount)
/** `GET /api/account/export`: everything held about the signed-in person, as a file. */
route.get('/account/export', 'Actions/Auth/DataExportAction').middleware('auth').rateLimit(3, 'hour')
/** `DELETE /api/account`: erase the account, once its password is given again. */
route.delete('/account', 'Actions/Auth/DeleteAccountAction').middleware('auth').rateLimit(5, 'minute')

route.get('/me', getMe)
route.post('/account/link', postAccountLink).rateLimit(20, 'minute')
route.post('/push/register', postPushRegister).rateLimit(20, 'minute')
route.post('/push/unregister', postPushUnregister).rateLimit(20, 'minute')

route.get('/loyalty', getLoyalty)

route.post('/loyalty/{slug}/redeem', postLoyaltyRedeem).rateLimit(20, 'minute')
/** The Co-op Pass: `GET /api/membership`, and buying or confirming and ending it. */
route.get('/membership', getMembership)
route.post('/membership/activate', postMembershipActivate).rateLimit(10, 'minute')
route.post('/membership/cancel', postMembershipCancel).rateLimit(10, 'minute')

route.get('/referrals', getReferrals)

route.get('/referrals/code', getReferralCode)

route.post('/referrals/code', postReferralCode).rateLimit(10, 'minute')

route.post('/referrals/redeem', postReferralsRedeem).rateLimit(15, 'minute')
route.post('/menu-photos/submit', postMenuPhotosSubmit).rateLimit(20, 'hour')
