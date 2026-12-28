import type { RouteRequest } from '../Request/route-request'
import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import type { GroupOrderStatus } from '../../Validators/GroupOrderStatus'
import { putGroupLines, readGroupOrder, removeGroupLine, renameGroupMember, setGroupStatus, startGroupOrder } from './group'
import { t } from '../Locale/translate'
import { enableGroupSplitPay, groupSplitSummary, markGroupSharePaid, myGroupCheckout, nativeGroupCard, prepareGroupCard } from './group-split'
import { sandboxKeys } from '../Payment/sandbox'
import { placePaidGroupOrder } from './place'
import { readJsonBody } from '../Request/body'
import { signedInUserId, visitorOf } from '../Request/identity'
import { errorReply, privateNoStore } from '../Request/replies'

/**
 * Group orders: one order that several people fill.
 *
 * `POST /api/groups` starts one at a restaurant. Everything else is keyed on
 * its code, which is what the shared link carries, and on who is asking: a
 * member changes their own lines, and only the person who started the group
 * removes anybody else's, stops additions or calls it off. Checking it out is
 * `POST /api/orders` with `groupCode`, like any other order.
 */
export function groupViewer(request: any) {
  return signedInUserId(request).then(userId => ({ visitorToken: visitorOf(request), userId }))
}

export function groupReply(result: Awaited<ReturnType<typeof readGroupOrder>>, created = false): Response {
  return result.ok
    ? Response.json({ data: result.data }, { status: created ? 201 : 200, headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

export async function postGroupStatus(request: any) {
  const statusCheck = await validateActionPayload(
    { status: (await request.all())?.status },
    { status: 'group-order-status' },
  )
  if (!statusCheck.valid)
    return Response.json({ message: t('group_order.missing') }, { status: 422, headers: privateNoStore })

  return groupReply(await setGroupStatus(request.getParam('code'), await groupViewer(request), statusCheck.validated.status as GroupOrderStatus))
}

export async function postGroupSplit(request: any) {
  const code = String(request?.getParam?.('code') ?? '')
  const host = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const res = await enableGroupSplitPay(code, host, body)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return response.json({ data: res.summary })
}

export async function getGroupSplit(request: any) {
  const code = String(request?.getParam?.('code') ?? '')
  const host = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const summary = await groupSplitSummary(code, host)
  const headers = { 'Cache-Control': 'private, no-store' }
  return summary
    ? Response.json({ data: summary }, { headers })
    : errorReply(404, 'group_not_found', t('replies.group_not_found'), { headers })
}

export async function getGroupSplitMine(request: any) {
  const code = String(request?.getParam?.('code') ?? '')
  const viewer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const result = await myGroupCheckout(code, viewer)
  const headers = { 'Cache-Control': 'private, no-store' }
  return result.ok
    ? Response.json({ data: result.data }, { headers })
    : Response.json({ message: result.reason }, { status: result.status, headers })
}

export async function postGroupSplitCard(request: any) {
  const code = String(request.getParam('code'))
  const uuid = String(request.getParam('uuid'))
  const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const headers = { 'Cache-Control': 'private, no-store' }
  const card = await prepareGroupCard(code, uuid, actor, undefined, body?.cancel === true ? 'cancel' : body?.verify === true ? 'verify' : 'resume')
  if (!card.ok)
    return Response.json({ message: card.reason }, { status: card.status, headers })
  if (card.state !== 'ready' || body?.verify === true)
    return Response.json({ data: { configured: false, paid: card.state === 'paid', processing: card.state === 'processing', canceled: card.state === 'canceled' } }, { headers })
  const keys = sandboxKeys()
  if ('reason' in keys)
    return Response.json({ message: keys.reason }, { status: 503, headers })
  return Response.json({ data: { configured: true, publishableKey: keys.publishable, clientSecret: card.clientSecret } }, { headers })
}

export async function postGroupSplitPlace(request: any) {
  const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const result = await placePaidGroupOrder(String(request.getParam('code')), actor)
  const headers = { 'Cache-Control': 'private, no-store' }
  return result.ok
    ? Response.json({ data: { trackingToken: result.trackingToken } }, { headers })
    : Response.json({ message: result.reason }, { status: 409, headers })
}

export async function postGroupSplitPaid(request: any) {
  const code = String(request?.getParam?.('code') ?? '')
  const uuid = String(request?.getParam?.('uuid') ?? '')
  const body = await readJsonBody(request)
  const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await markGroupSharePaid(code, uuid, body.paymentIntentId ? String(body.paymentIntentId) : undefined, actor)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return Response.json({ data: { paid: true } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postGroups(request: RouteRequest<'/groups'>) {
  return groupReply(await startGroupOrder(await groupViewer(request), await request.all()), true)
}

export async function getGroup(request: RouteRequest<'/groups/{code}'>) {
  const business = request.get('business') ?? ''
  return groupReply(await readGroupOrder(request.getParam('code'), business, await groupViewer(request)))
}

export async function postGroupLines(request: RouteRequest<'/groups/{code}/lines'>) {
  return groupReply(await putGroupLines(request.getParam('code'), await groupViewer(request), await request.all()))
}

export async function postGroupName(request: RouteRequest<'/groups/{code}/name'>) {
  return groupReply(await renameGroupMember(request.getParam('code'), await groupViewer(request), await request.all()))
}

export async function postGroupLineRemove(request: RouteRequest<'/groups/{code}/lines/{id}/remove'>) {
  return groupReply(await removeGroupLine(request.getParam('code'), Number(request.getParam('id')), await groupViewer(request)))
}

export async function postGroupSplitNative(request: RouteRequest<'/groups/{code}/split/{uuid}/native'>) {
  const actor = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const { status, ...result } = await nativeGroupCard(String(request.getParam('code')), String(request.getParam('uuid')), actor)
  return Response.json(result, { status, headers: privateNoStore })
}
