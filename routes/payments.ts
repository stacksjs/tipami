import { route } from '@stacksjs/router'
import { receiveOrderPaymentWebhook } from '../app/Actions/Payment/order-webhook'
import { getMoneyBalances, getMoneyStatement, getPaymentNotice, postMoneyPayout, postPaymentConfirm, postPaymentIntent, postPaymentNative, postPaymentNativeConfirm, postPaymentNativeIntent } from '../app/Actions/Payment/endpoints'

/**
 * Checkout and payments.
 *
 * Card and wallet payments, the native payment hand-off, payment webhooks, and ledger statements and payouts.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Payment/endpoints.ts.
 */

route.get('/money/balances', getMoneyBalances)
route.get('/money/{partyType}/{id}', getMoneyStatement)
route.post('/money/{partyType}/{id}/payout', postMoneyPayout).rateLimit(10, 'minute')

/**
 * Payment.
 *
 * Sandbox only. `preparePayment` refuses a live Stripe key outright, so these
 * endpoints cannot be pointed at a real account by configuration alone.
 */
route.post('/payment/order-webhook', receiveOrderPaymentWebhook).skipCsrf()

route.get('/payment/notice', getPaymentNotice)

route.post('/payment/{orderId}/native', postPaymentNative).rateLimit(60, 'minute')
route.post('/payment/native/intent', postPaymentNativeIntent).rateLimit(60, 'minute')
route.post('/payment/native/confirm', postPaymentNativeConfirm).rateLimit(60, 'minute')
route.post('/payment/{orderId}/intent', postPaymentIntent).rateLimit(60, 'minute')
route.post('/payment/confirm', postPaymentConfirm).rateLimit(60, 'minute')
