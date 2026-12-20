import { response, route } from '@stacksjs/router'
import { paymentNotice } from '../app/Actions/Payment/checkout'
import { receiveOrderPaymentWebhook } from '../app/Actions/Payment/order-webhook'
import { getMoneyBalances, getMoneyStatement, postMoneyPayout, postPaymentConfirm, postPaymentIntent, postPaymentNative, postPaymentNativeConfirm, postPaymentNativeIntent } from '../app/Actions/Payment/endpoints'

/**
 * Checkout and payments.
 *
 * Card and wallet payments, the native payment hand-off, payment webhooks, and ledger statements and payouts.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Payment/endpoints.ts.
 */

route.get('/money/balances', getMoneyBalances)
route.get('/money/{partyType}/{id}', getMoneyStatement)
route.post('/money/{partyType}/{id}/payout', postMoneyPayout)

/**
 * Payment.
 *
 * Sandbox only. `preparePayment` refuses a live Stripe key outright, so these
 * endpoints cannot be pointed at a real account by configuration alone.
 */
route.post('/payment/order-webhook', request => receiveOrderPaymentWebhook(request)).skipCsrf()

route.get('/payment/notice', async () => {
  return response.json({ data: paymentNotice() })
})

route.post('/payment/{orderId}/native', postPaymentNative)
route.post('/payment/native/intent', postPaymentNativeIntent)
route.post('/payment/native/confirm', postPaymentNativeConfirm)
route.post('/payment/{orderId}/intent', postPaymentIntent)
route.post('/payment/confirm', postPaymentConfirm)
