import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import type { RefundSettler } from '../../Validators/RefundSettler'
import { marketplaceDineRefunds, recheckDineRefund, settleDineRefundOutside } from '../Dine/refunds'
import { cancellationPaymentForOrder, cancellationPayments, retryCancellationPayment } from '../Order/cancel'
import { readCancellationRefundEvidence } from '../Order/refund'
import { can } from '../Account/access'
import { demoBusinessIds, demoOnly, mayActOn, maySeePlatformMoney } from '../Account/demo-scope'
import { t } from '../Locale/translate'
import { unplacedGroupPayments } from '../Order/group-abandonment'
import { connectTransferBalance } from '../Payment/connect-transfer-balance'
import { pendingDestinationSettlements, recheckDestinationSettlement } from '../Payment/destination-settlement'
import { markReversalHandled, openPaymentReversals } from '../Payment/reversals'
import { pendingWalletTransfers, recheckWalletTransfer } from '../Payment/wallet-transfer'
import { marketplacePackingHolds } from '../Csa/boxes'
import { recheckOrderIssueRefund } from '../Order/issue-refund'
import { decideAdminOrderIssue, openAdminOrderIssues } from '../Order/issues'
import { readSupportRefundSettlement, resolveSupportRefundSettlement } from '../Order/support-refund-settlement'
import { readJsonBody } from '../Request/body'
import { viewerOf } from '../Request/identity'
import { demoRefusal, errorReply, privateNoStore, refuse } from '../Request/replies'
import type { RouteRequest } from '../Request/route-request'

export async function getAdminFarmBoxHolds(request: RouteRequest<'/admin/farm-box-holds'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'shares.review_holds'))
    return refuse(viewer)

  // A real farm's held boxes are its members' deliveries: the public demo operator sees the demo's own farms.
  const holds = await marketplacePackingHolds(new Date(), await demoBusinessIds(viewer))
  return Response.json({ data: holds }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getAdminUnplacedGroupPayments(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const groups = await demoOnly(viewer, await unplacedGroupPayments(), group => ({ group: group.groupId }))
  return Response.json({ data: groups }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getAdminCancellationPayments(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const payments = await demoOnly(viewer, await cancellationPayments(), payment => ({ cancellation: payment.id }))
  return Response.json({ data: payments }, { headers: { 'Cache-Control': 'private, no-store' } })
}

async function validPositiveId(raw: unknown): Promise<number | null> {
  const check = await validateActionPayload({ id: Number(raw) }, { id: 'positive-id' })
  return check.valid ? Number(check.validated.id) : null
}

export async function getAdminCancellationPaymentsByOrder(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  if (!await mayActOn(viewer, { order: id }))
    return demoRefusal()
  const validId = await validPositiveId(id)
  const data = validId !== null ? await cancellationPaymentForOrder(validId) : null
  return Response.json({ data }, { status: data ? 200 : 404, headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getAdminCancellationPaymentRefundEvidence(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const id = Number(request?.getParam?.('id'))
  if (!await mayActOn(viewer, { cancellation: id }))
    return demoRefusal()
  const validId = await validPositiveId(id)
  const data = validId !== null ? await readCancellationRefundEvidence(validId) : null
  return Response.json({ data }, { status: data ? 200 : 404, headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postAdminCancellationPaymentRetry(request: any) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const cancellationId = await validPositiveId(request?.getParam?.('id'))
  if (cancellationId !== null && !await mayActOn(viewer, { cancellation: cancellationId, money: true }))
    return demoRefusal()
  if (cancellationId === null || !await retryCancellationPayment(cancellationId))
    return response.json({ message: t('marketplace.payment_review_unavailable') }, 409)

  return response.json({ data: { ok: true } })
}

export async function getAdminConnectTransferBalance(request: RouteRequest<'/admin/connect-transfer-balance'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)
  if (!maySeePlatformMoney(viewer))
    return demoRefusal()

  return Response.json({ data: await connectTransferBalance() }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getAdminWalletTransfers(request: RouteRequest<'/admin/wallet-transfers'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const transfers = await demoOnly(viewer, await pendingWalletTransfers(), transfer => ({ order: transfer.orderId }))
  return Response.json({ data: transfers }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getAdminDestinationSettlements(request: RouteRequest<'/admin/destination-settlements'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)
  const settlements = await demoOnly(viewer, await pendingDestinationSettlements(), settlement => ({ order: settlement.orderId }))
  return Response.json({ data: settlements }, { headers: privateNoStore })
}

export async function postAdminDestinationSettlementRecheck(request: RouteRequest<'/admin/destination-settlements/{id}/recheck'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const rawOrderId = Number(request.getParam('id'))
  if (!await mayActOn(viewer, { order: rawOrderId, money: true }))
    return demoRefusal()
  const orderId = await validPositiveId(rawOrderId)
  if (orderId === null)
    return Response.json({ data: null }, { status: 404, headers: privateNoStore })
  try {
    const state = await recheckDestinationSettlement(orderId)
    return Response.json({ data: state ? { state } : null }, { status: state ? 200 : 404, headers: privateNoStore })
  }
  catch {
    return Response.json({ data: null }, { status: 503, headers: privateNoStore })
  }
}

export async function postAdminWalletTransferRecheck(request: RouteRequest<'/admin/wallet-transfers/{id}/recheck'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const rawOrderId = Number(request.getParam('id'))
  if (!await mayActOn(viewer, { order: rawOrderId, money: true }))
    return demoRefusal()
  const orderId = await validPositiveId(rawOrderId)
  if (orderId === null || !await recheckWalletTransfer(orderId))
    return response.json({ message: t('marketplace.transfer_recheck_unavailable') }, 409)

  return response.json({ data: { ok: true } })
}

export async function getAdminDineRefunds(request: RouteRequest<'/admin/dine-refunds'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const refunds = await demoOnly(viewer, await marketplaceDineRefunds(), refund => ({ dineRefund: refund.id }))
  return Response.json({ data: refunds }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postAdminDineRefundRecheck(request: RouteRequest<'/admin/dine-refunds/{id}/recheck'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const rawId = Number(request?.getParam?.('id'))
  if (!await mayActOn(viewer, { dineRefund: rawId, money: true }))
    return demoRefusal()
  const id = await validPositiveId(rawId)
  const rechecked = id !== null && await recheckDineRefund(id)
  if (rechecked === 'credited')
    return errorReply(409, 'already_credited', t('dine_refunds.already_credited'))
  if (!rechecked)
    return response.json({ message: t('dine_refunds.unavailable') }, 409)

  return response.json({ data: { ok: true } }, 202)
}

export async function postAdminDineRefundSettled(request: RouteRequest<'/admin/dine-refunds/{id}/settled'>) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'payments.review'))
    return refuse(viewer)

  const rawId = Number(request?.getParam?.('id'))
  if (!await mayActOn(viewer, { dineRefund: rawId, money: true }))
    return demoRefusal()
  const { by } = await readJsonBody(request)
  const settlerCheck = await validateActionPayload({ by }, { by: 'refund-settler' })
  if (!settlerCheck.valid)
    return response.json({ message: t('dine_refunds.unavailable') }, 422)
  const id = await validPositiveId(rawId)
  const settled = id !== null && await settleDineRefundOutside(id, settlerCheck.validated.by as RefundSettler, viewer.id)
  if (settled === 'credited')
    return errorReply(409, 'already_credited', t('dine_refunds.already_credited'))
  if (!settled)
    return response.json({ message: t('dine_refunds.unavailable') }, 409)

  return response.json({ data: { ok: true } })
}

export async function getAdminPaymentReversals(request: RouteRequest<'/admin/payment-reversals'>) {
  const viewer = await viewerOf(request)
  if (!can(viewer, 'payments.review'))
    return refuse(viewer)

  const reversals = await demoOnly(viewer, await openPaymentReversals(), reversal => ({ reversal: reversal.id }))
  return Response.json({ data: reversals }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postAdminPaymentReversalHandled(request: RouteRequest<'/admin/payment-reversals/{id}/handled'>) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'payments.review'))
    return refuse(viewer)

  const rawId = Number(request.getParam('id'))
  if (!await mayActOn(viewer, { reversal: rawId, money: true }))
    return demoRefusal()
  const id = await validPositiveId(rawId)
  return id !== null && await markReversalHandled(id, viewer.id)
    ? response.json({ data: { ok: true } })
    : response.json({ message: t('payment_reversals.unavailable') }, 409)
}

export async function getAdminIssues(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'payments.review'))
    return refuse(viewer)
  const query: Record<string, string | undefined> = request?.query ?? {}
  const order = query.orderId ?? null
  const headers = { 'Cache-Control': 'private, no-store' }
  let orderId: number | undefined
  if (order !== null) {
    const parsed = /^[0-9]+$/.test(order) ? await validPositiveId(order) : null
    if (parsed === null)
      return errorReply(422, 'order_number_invalid', t('replies.order_number_invalid'), { headers })
    orderId = parsed
  }

  // A real buyer's claim names them and their order: the public demo operator sees the demo's own.
  const issues = await openAdminOrderIssues(query.includeResolved === '1', orderId)
  return Response.json({ data: await demoOnly(viewer, issues, issue => ({ issue: issue.id })) }, { headers })
}

export async function getAdminIssueSettlement(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'payments.review'))
    return refuse(viewer)
  const rawId = Number(request.getParam('id'))
  if (!await mayActOn(viewer, { issue: rawId }))
    return demoRefusal()
  const id = await validPositiveId(rawId)
  const data = id !== null ? await readSupportRefundSettlement(id) : null
  return Response.json(data ? { data } : { data: null }, {
    status: data ? 200 : 404,
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

export async function postAdminIssueSettlementResolve(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'payments.review'))
    return refuse(viewer)
  const id = Number(request?.getParam?.('id') ?? 0)
  if (!await mayActOn(viewer, { issue: id, money: true }))
    return demoRefusal()
  const body = await readJsonBody(request)
  const res = await resolveSupportRefundSettlement(id, viewer.id, {
    method: body.method,
    expectedAmountCents: body.expectedAmountCents,
    reference: body.reference,
    note: body.note,
  })
  const headers = { 'Cache-Control': 'private, no-store' }
  if (!res.ok)
    return Response.json({ message: res.reason, code: res.code }, { status: res.status, headers })
  return Response.json({ data: res.reimbursement }, { status: 200, headers })
}

export async function postAdminIssueDecide(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'payments.review'))
    return refuse(viewer)
  const issueId = Number(request?.getParam?.('id') ?? 0)
  if (!await mayActOn(viewer, { issue: issueId, money: true }))
    return demoRefusal()
  const body = await readJsonBody(request)
  const res = await decideAdminOrderIssue(issueId, body.decision)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status ?? 422)
  return response.json({ data: res.issue })
}

export async function postAdminIssueRecheck(request: any) {
  const viewer = await viewerOf(request)
  if (!viewer || !can(viewer, 'payments.review'))
    return refuse(viewer)
  const rawId = Number(request?.getParam?.('id') ?? 0)
  if (!await mayActOn(viewer, { issue: rawId, money: true }))
    return demoRefusal()
  const id = await validPositiveId(rawId)
  if (id === null || !await recheckOrderIssueRefund(id))
    return errorReply(409, 'refund_recheck_none', t('replies.refund_recheck_none'))
  return Response.json({ data: { ok: true } }, { status: 202, headers: { 'Cache-Control': 'private, no-store' } })
}
