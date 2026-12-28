import { log } from '@stacksjs/logging'
import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { schema } from '@stacksjs/validation'
import { confirmAdjustment, payAdjustment } from '../Order/adjustments'
import { can, canReadStatement } from '../Account/access'
import { demoOnly, mayActOn, partyRef } from '../Account/demo-scope'
import { t } from '../Locale/translate'
import { confirmPayment, nativeOrderPayment, paymentNotice, preparePayment } from './checkout'
import { prepareGroupCard } from '../Order/group-split'
import { sandboxKeys } from './sandbox'
import { readNativeGroupPayment, readNativePayment, signNativePayment } from './native-handoff'
import type { PartyType } from '../Money/statements'
import { ledgerCurrency, outstandingBalances, recordPayout, statementCursor, statementFor } from '../Money/statements'
import { settleCourierTransfer } from '../Courier/transfer'
import { signedInUserId, viewerOf, visitorOf } from '../Request/identity'
import { demoRefusal, errorReply, privateNoStore, refuse } from '../Request/replies'
import type { RouteRequest } from '../Request/route-request'

/**
 * Statements.
 *
 * `GET /api/money/{partyType}/{id}` and `GET /api/money/balances`
 *
 * Every figure is a sum over the ledger, never recomputed from orders: one
 * place decides what a party is owed, and every screen reads it.
 * For the next page, pass the selected currency and the returned nextCursor as before.
 */
export async function getMoneyBalances(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'earnings.read.all'))
    return refuse(viewer)

  // The public demo operator sees the demo's own places and couriers, never
  // a real merchant's or courier's money, nor the platform's.
  const balances = await demoOnly(viewer, await outstandingBalances(), balance => partyRef(balance.partyType, balance.partyId))
  return Response.json({ data: balances }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getMoneyStatement(request: any) {
  const partyType = String(request?.getParam?.('partyType') ?? '')
  const partyId = Number(request?.getParam?.('id') ?? 0)

  if (!['business', 'courier', 'platform', 'tax'].includes(partyType))
    return errorReply(422, 'party_invalid', t('replies.party_invalid'))

  const viewer = await viewerOf(request)

  if (!await canReadStatement(viewer, partyType, partyId))
    return refuse(viewer)
  if (!await mayActOn(viewer, partyRef(partyType, partyId)))
    return demoRefusal()

  const requestedCurrency = request?.query?.currency
  const currency = ledgerCurrency(requestedCurrency)
  if (!Number.isSafeInteger(partyId) || partyId < 0 || (requestedCurrency !== undefined && !currency))
    return response.json({ message: t('earnings.payout_error_invalid') }, 422)

  const requestedCursor = request?.query?.before
  const before = statementCursor(requestedCursor)
  if (requestedCursor !== undefined && (!before || !currency))
    return response.json({ message: t('earnings.invalid_cursor') }, 422)

  const statement = await statementFor(partyType as PartyType, partyId, currency, before, { operator: can(viewer, 'payouts.record') })

  if (!statement)
    return response.json({ message: t('earnings.no_statement') }, 404)

  return Response.json({ data: statement }, { headers: { 'Cache-Control': 'private, no-store' } })
}

/** `POST /api/money/{partyType}/{id}/payout` */
export async function postMoneyPayout(request: any) {
  const partyType = String(request?.getParam?.('partyType') ?? '')
  const partyId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)

  if (!can(viewer, 'payouts.record'))
    return refuse(viewer)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  if (partyType !== 'business' && partyType !== 'courier')
    return response.json({ message: t('earnings.payout_error_party') }, 422)

  const payoutCheck = await validateActionPayload(
    {
      amountCents: body?.amountCents,
      ...(body?.currency !== undefined && { currency: body.currency }),
      ...(body?.requestId !== undefined && { requestId: body.requestId }),
    },
    {
      amountCents: 'minor-units:positive',
      currency: { rule: schema.string() },
      requestId: { rule: schema.string() },
    },
  )
  if (!payoutCheck.valid)
    return response.json({ message: t('earnings.payout_error_invalid') }, 422)

  const amountCents = Number(payoutCheck.validated.amountCents)

  if (partyType === 'courier') {
    if (!await mayActOn(viewer, { courier: partyId, money: true }))
      return response.json({ message: t('earnings.payout_error_demo_scope'), code: 'demo_scope' }, 403)
    const transfer = await settleCourierTransfer(partyId, amountCents, ledgerCurrency(body.currency), body.requestId?.toLowerCase())
    const headers = { 'Cache-Control': 'private, no-store' }
    if (!transfer.ok)
      return Response.json({ message: t(`earnings.courier_transfer_error_${transfer.reason}`) }, {
        status: transfer.reason === 'conflict' ? 409 : 422, headers,
      })
    return Response.json({ data: { state: transfer.state } }, { status: transfer.state === 'settled' ? 200 : 202, headers })
  }

  const result = await recordPayout(partyType, partyId, amountCents, { currency: body.currency, requestId: body.requestId, operator: viewer })

  if (!result.ok)
    return response.json({ message: t(`earnings.payout_error_${result.reason}`), code: result.reason }, result.reason === 'conflict' ? 409 : result.reason === 'demo_scope' ? 403 : 422)

  return response.json({ data: { paidCents: result.paidCents, currency: result.currency } })
}

function paymentConfirmed(result: { ok: true, processing?: true, sepaDebit?: true }): Response {
  const data = result.processing
    ? { ok: true, processing: true, ...(result.sepaDebit ? { sepaDebit: true } : {}) }
    : { ok: true }
  return Response.json({ data }, { headers: privateNoStore })
}

export async function postPaymentNative(request: RouteRequest<'/payment/{orderId}/native'>) {
  const payment = await nativeOrderPayment(Number(request.getParam('orderId')), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })
  if (!payment)
    return Response.json({ message: t('payment_errors.missing') }, { status: 404, headers: privateNoStore })
  if (payment.state !== 'payment')
    return Response.json({ data: { state: payment.state } }, { headers: privateNoStore })
  const token = signNativePayment(payment.grant)
  return token
    ? Response.json({ data: { state: 'payment', path: `/payment/native#${token}` } }, { headers: privateNoStore })
    : Response.json({ message: t('payment_errors.unavailable') }, { status: 503, headers: privateNoStore })
}

async function nativeSharePayment(grant: NonNullable<ReturnType<typeof readNativeGroupPayment>>, confirm: boolean) {
  const headers = privateNoStore
  const card = await prepareGroupCard(grant.code, grant.shareUuid, grant, undefined, confirm ? 'verify' : 'resume')
  if (!card.ok)
    return Response.json({ message: card.reason }, { status: card.status, headers })
  if (card.state === 'paid' || card.state === 'processing')
    return Response.json({ data: { ok: true, configured: false, paid: card.state === 'paid', processing: card.state === 'processing' } }, { headers })
  if (confirm || card.state !== 'ready')
    return Response.json({ message: t('payment_errors.not_completed') }, { status: 409, headers })
  const keys = sandboxKeys()
  if ('reason' in keys)
    return Response.json({ message: keys.reason }, { status: 503, headers })
  return Response.json({ data: {
    configured: true, publishableKey: keys.publishable, clientSecret: card.clientSecret,
    amountCents: card.amountCents, currency: card.currency,
  } }, { headers })
}

// Browser observations are untrusted diagnostics. Never log grants, provider IDs,
// request bodies or failure messages, and never use a report to settle an order.
function recordNativePaymentResponse(
  grant: NonNullable<ReturnType<typeof readNativePayment>>,
  step: 'intent' | 'confirm',
  status: number,
  outcome: 'ready' | 'unavailable' | 'paid' | 'processing' | 'rejected',
  reported?: unknown,
) {
  const valid = reported === 'provider' || reported === 'transport'
    || (typeof reported === 'number' && Number.isInteger(reported) && reported >= 100 && reported <= 599)
  log.info('Native payment response', {
    orderId: grant.orderId,
    subject: grant.changeId ? 'adjustment' : 'order',
    step,
    status,
    outcome,
    ...(valid ? { browserConfirmation: reported } : {}),
  })
}

export async function postPaymentNativeIntent(request: RouteRequest<'/payment/native/intent'>) {
  const body = await request.all()
  const token = body?.token
  const share = readNativeGroupPayment(token)
  if (share)
    return nativeSharePayment(share, false)
  const grant = readNativePayment(token)
  const setup = grant && (grant.changeId && grant.trackingToken
    ? await payAdjustment(grant.trackingToken, grant, grant.changeId)
    : await preparePayment(grant.orderId, grant))
  const response = setup
    ? Response.json({ data: setup }, { headers: privateNoStore })
    : Response.json({ message: t('checkout.native_payment_reopen') }, { status: 404, headers: privateNoStore })
  if (grant) {
    const outcome = !setup ? 'rejected' : setup.paid ? 'paid' : setup.processing ? 'processing' : setup.configured ? 'ready' : 'unavailable'
    recordNativePaymentResponse(grant, 'intent', response.status, outcome, body?.confirmationStatus)
  }
  return response
}

export async function postPaymentNativeConfirm(request: RouteRequest<'/payment/native/confirm'>) {
  const body = await request.all()
  const share = readNativeGroupPayment(body?.token)
  if (share)
    return nativeSharePayment(share, true)
  const grant = readNativePayment(body?.token)
  if (!grant)
    return Response.json({ message: t('checkout.native_payment_reopen') }, { status: 404, headers: privateNoStore })

  const result = grant.changeId && grant.trackingToken
    ? await confirmAdjustment(grant.trackingToken, grant, grant.changeId)
    : await confirmPayment(typeof body?.transactionId === 'string' ? body.transactionId : '', grant)
  const response = result.ok
    ? paymentConfirmed(result)
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
  recordNativePaymentResponse(grant, 'confirm', response.status, !result.ok ? 'rejected' : 'processing' in result && result.processing ? 'processing' : 'paid')
  return response
}

export async function postPaymentIntent(request: any) {
  const setup = await preparePayment(Number(request?.getParam?.('orderId') ?? 0), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })

  return setup
    ? Response.json({ data: setup }, { headers: privateNoStore })
    : Response.json({ message: t('payment_errors.missing') }, { status: 404, headers: privateNoStore })
}

export async function postPaymentConfirm(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await confirmPayment(typeof body?.transactionId === 'string' ? body.transactionId : '', {
    expectedOrderId: body?.orderId,
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
  })

  return result.ok
    ? paymentConfirmed(result)
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

export async function getPaymentNotice() {
  return response.json({ data: paymentNotice() })
}
