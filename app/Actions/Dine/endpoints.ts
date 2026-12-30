import type { RouteRequest } from '../Request/route-request'
import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import type { DineSplitMode } from '../../Validators/DineSplitMode'
import type { DineSplit } from './bill'
import { dineBill, freezeDineBill, tableBill } from './bill'
import { beginDinePayment, dineBillingConfigured, dinePaymentStatus } from './billing'
import { TAB_SECRET_COOKIE, secretFromCookie, sessionForToken, tabSecretCookie } from './tables'
import { currentLocale, t } from '../Locale/translate'
import { storefrontOrigin } from '../Request/context'
import { buyerReservationPage, cancelTableReservation, createTableReservation, reservationSlotsFor } from './reservations'
import { joinWaitlist, leaveWaitlist, publicWaitlistStatus } from './waitlist'
import { readJsonBody } from '../Request/body'
import { signedInUserId, visitorOf } from '../Request/identity'
import { errorReply, privateNoStore } from '../Request/replies'

/**
 * Resolve a scanned table code.
 *
 * `GET /api/table-sessions/{token}`
 *
 * Scans use the printed token. Merchant table management uses numeric IDs.
 *
 * Opens a tab if the table has none. Scanning is what opens a tab: asking
 * someone to press "start a tab" after they have already scanned the code is a
 * step that exists only in the data model.
 */
export async function getTableSession(request: any) {
  const token = String(request?.getParam?.('token') ?? request?.params?.token ?? '')
  const reference = request.get('bill') ?? undefined
  const result = await sessionForToken(token, { secret: tabSecretOf(request), billReference: reference })

  if (!result.ok && result.reason === 'tab_private')
    return Response.json({ message: t('table.error_tab_private'), code: 'tab_private' }, { status: 403, headers: privateNoStore })
  if (!result.ok)
    return Response.json({ message: t('table.code_no_match'), code: 'table_not_found' }, { status: 404, headers: privateNoStore })

  const { session, joinSecret } = result
  // A receipt's bill reference was checked against this tab by sessionForToken.
  const bill = session.tab.status === 'open'
    ? null
    : reference !== undefined ? await dineBill(session.tab.id) : await tableBill(token, session.tab.id, joinSecret ?? '')

  if (reference !== undefined && bill?.reference !== reference)
    return Response.json({ message: t('table.code_no_match'), code: 'table_not_found' }, { status: 404, headers: privateNoStore })

  const headers: Record<string, string> = { ...privateNoStore }
  if (joinSecret)
    headers['Set-Cookie'] = tabSecretCookieHeader(session.tab.id, joinSecret)

  return Response.json({ data: { ...session, bill, testCheckout: dineBillingConfigured(), joinSecret } }, { headers })
}

/**
 * The secret that reaches a dine-in tab (see `Dine/tables.ts`): the native app
 * and an invite link send it as `X-Tab-Secret`, the web keeps it in an
 * httpOnly cookie set when the tab is opened or joined.
 */
export function tabSecretOf(request: any, tabId?: number): string {
  const header = String(request?.headers?.get?.('x-tab-secret') ?? '').trim()
  if (header)
    return header
  const cookies = String(request?.headers?.get?.('cookie') ?? '')
  const match = new RegExp(`(?:^|;\\s*)${TAB_SECRET_COOKIE}=([^;]+)`).exec(cookies)
  if (!match)
    return ''
  try {
    return secretFromCookie(decodeURIComponent(match[1]!), tabId)
  }
  catch {
    return ''
  }
}

function tabSecretCookieHeader(tabId: number, secret: string): string {
  const cookie = `${TAB_SECRET_COOKIE}=${encodeURIComponent(tabSecretCookie(tabId, secret))}; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax`
  return storefrontOrigin().startsWith('https://') ? `${cookie}; Secure` : cookie
}

/** Begin the payment stage for a table whose rounds have all been served. */
export async function postTabBill(request: any) {
  const tabId = Number(request?.getParam?.('id') ?? 0)
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const requested = body?.split
  const modeCheck = await validateActionPayload({ mode: requested?.mode }, { mode: 'dine-split-mode' })
  if (!modeCheck.valid)
    return dineFailure(422, 'invalid_split')

  const mode = modeCheck.validated.mode as DineSplitMode
  let split: DineSplit | undefined
  if (mode === 'single_payer')
    split = { mode: 'single_payer' }
  else if (mode === 'even')
    split = { mode: 'even', diners: requested.diners }
  else if (mode === 'by_item' && Array.isArray(requested.assignments)
    && requested.assignments.every((item: any) => Number.isSafeInteger(item?.itemId) && Number.isSafeInteger(item?.diner)))
    split = { mode: 'by_item', diners: requested.diners, assignments: requested.assignments }

  if (!split)
    return dineFailure(422, 'invalid_split')
  if (!dineBillingConfigured())
    return dineFailure(503, 'billing_unavailable')

  const result = await freezeDineBill(String(body?.tableCode ?? ''), tabId, tabSecretOf(request, tabId), split)
  return result.ok
    ? Response.json({ data: result.bill }, { headers: privateNoStore })
    : dineFailure(result.reason === 'table_not_found' ? 404 : 422, result.reason)
}

/** A table's bill or payment could not go ahead; every reason has its sentence under `table.error_*`. */
function dineFailure(status: number, reason: string) {
  return errorReply(status, reason, t(`table.error_${reason}`), { headers: privateNoStore })
}

export async function postTabBillStatus(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const tabId = Number(request?.getParam?.('id') ?? 0)
  const bill = await tableBill(String(body?.tableCode ?? ''), tabId, tabSecretOf(request, tabId))
  const known = bill && bill.reference === body?.reference
  return known ? Response.json({ data: bill }, { headers: privateNoStore }) : dineFailure(404, 'table_not_found')
}

export async function postTabShareCheckout(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const tabId = Number(request?.getParam?.('id') ?? 0)
  const result = await beginDinePayment(
    String(body?.tableCode ?? ''),
    tabId,
    tabSecretOf(request, tabId),
    Number(request?.getParam?.('number') ?? 0),
    { visitorToken: visitorOf(request), userId: await signedInUserId(request) },
    currentLocale(),
  )
  if (result.checkoutUrl)
    return Response.json({ data: { checkoutUrl: result.checkoutUrl } }, { status: result.status, headers: privateNoStore })
  // A session Stripe created without a URL cannot be paid: the provider failed.
  return result.reason ? dineFailure(result.status, result.reason) : dineFailure(502, 'provider_unavailable')
}

export async function getDineCheckout(request: any) {
  const result = await dinePaymentStatus(String(request?.getParam?.('reference') ?? ''), {
    visitorToken: visitorOf(request), userId: await signedInUserId(request),
  })
  return result ? Response.json({ data: result }, { headers: privateNoStore }) : dineFailure(404, 'share_unavailable')
}

export async function getBusinessWaitlist(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const status = await publicWaitlistStatus(slug)
  const headers = { 'Cache-Control': 'no-store' }
  if (!status)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'), { headers })
  return Response.json({ data: status }, { headers })
}

export async function postBusinessWaitlist(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const body = await readJsonBody(request)
  const res = await joinWaitlist(slug, buyer, {
    guestName: String(body.guestName ?? ''),
    partySize: Number(body.partySize ?? 2),
    contactPhone: body.contactPhone ? String(body.contactPhone) : undefined,
  })
  if (!res.ok)
    return response.json({ message: res.reason, code: res.code }, res.status)
  return response.json({ data: res.entry }, 201)
}

/** `DELETE /api/waitlist/{uuid}` */
export async function deleteWaitlistEntry(request: any) {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  return response.json({ data: { left: await leaveWaitlist(String(request?.getParam?.('uuid') ?? ''), buyer) } })
}

export async function getBusinessReservations(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const query: Record<string, string | undefined> = request?.query ?? {}
  const date = query.date ?? undefined
  const day = query.day ? Number(query.day) : undefined
  const partySize = query.partySize ? Number(query.partySize) : undefined
  const data = await reservationSlotsFor(slug, { date, day, partySize })
  if (!data)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))
  return Response.json({ data }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function postBusinessReservations(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const body = await readJsonBody(request)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await createTableReservation(slug, buyer, {
    guestName: String(body.guestName ?? ''),
    partySize: Number(body.partySize ?? 2),
    date: String(body.date ?? ''),
    time: String(body.time ?? ''),
    guestPhone: body.guestPhone ? String(body.guestPhone) : undefined,
    notes: body.notes ? String(body.notes) : undefined,
  })
  if (!res.ok)
    return response.json({ message: res.reason, code: res.code }, res.status)
  return Response.json({ data: res.reservation }, { status: 201, headers: { 'Cache-Control': 'private, no-store' } })
}

export async function deleteReservation(request: any) {
  const id = Number(request?.getParam?.('id') ?? 0)
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  const res = await cancelTableReservation(id, buyer)
  if (!res.ok)
    return response.json({ message: res.reason }, res.status)
  return Response.json({ data: { ok: true, id: res.id } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getMyReservations(request: RouteRequest<'/reservations/mine'>) {
  const buyer = { visitorToken: visitorOf(request), userId: await signedInUserId(request) }
  return Response.json(await buyerReservationPage(buyer, String(request?.query?.cursor ?? '')), { headers: privateNoStore })
}
