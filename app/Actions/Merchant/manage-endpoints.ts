import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { tipamiQrSvg } from '../../Shared/tipami-qr'
import type { DineShareCloseMode } from '../../Validators/DineShareCloseMode'
import { menuAvailabilityEditor, saveMenuAvailability } from './menu-availability'
import { requestDineRefund, restaurantDinePayments } from '../Dine/refunds'
import { tableCodesFor } from '../Dine/tables'
import { addManagedTable, bulkAddManagedTables, changeManagedTable, managedTables, saveManagedTableLayout } from '../Dine/manage-tables'
import { closeEmptyMerchantTab, merchantTabs } from '../Dine/merchant-tabs'
import { settleShareOutside } from '../Dine/settle-outside'
import { updateHours } from './hours'
import { addManagedPromo, managedPromos, updateManagedPromo } from './promos'
import { createCsaPlan, updateCsaPlan } from '../Csa/manage-plans'
import { manageView, updateFulfilment, updateItem, updateKitchenProfile } from './manage'
import { archiveMenuItem, menuItemEditor, saveMenuItem } from './menu-item'
import { readMenuOptions, saveMenuOptions } from './menu-options'
import { canActOnBusiness } from '../Account/access'
import { mayActOn } from '../Account/demo-scope'
import { t } from '../Locale/translate'
import { storefrontOrigin } from '../Request/context'
import { merchantConnectAccess, merchantConnectStatus, startMerchantConnect } from '../Payment/merchant-connect'
import { seasonFor } from '../Csa/membership'
import { reviewPathFor } from '../Review/link'
import { readJsonBody } from '../Request/body'
import { viewerOf } from '../Request/identity'
import { demoRefusal, errorReply, privateNoStore, refuse } from '../Request/replies'
import type { RouteRequest } from '../Request/route-request'

/**
 * The merchant's own edits.
 *
 * There are no merchant accounts here, so the business is named in the path
 * rather than resolved from a session. That is the demo's honest limitation,
 * not a design: every action already takes the business first, so a real
 * deployment swaps the source of that argument and nothing else.
 */
/**
 * `GET /api/manage/{slug}/shares` - a farm's own view of its season.
 *
 * Behind `shares.manage`, which only a farm holds. Until this existed that
 * permission opened nothing: the shares feature had a customer side and no
 * operator side, so the one kind of business here that sells a subscription
 * could not see the subscriptions.
 */
/**
 * `GET /api/manage/{slug}/codes` - a business's table codes.
 *
 * Behind `business.codes` and the team that owns the business. The printable
 * sheet used to carry these in the page itself, which made every restaurant's
 * codes readable by anyone who guessed the URL - and a table code is what
 * opens a tab at that table.
 *
 * The QR is still an SVG rendered here rather than in the browser: it prints
 * at any size without going soft and gives a phone camera a real vector. Only
 * the delivery changed.
 */
export async function getManageCodes(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'business.codes'))
    return refuse(viewer)

  /*
   * The site's origin, not this API's.
   *
   * A diner scans one of these at the table and has to land on the site.
   * Taking the origin off the incoming request gave them the API's own port,
   * which is a QR code pointing at a JSON endpoint.
   */
  const codes = await tableCodesFor(slug, storefrontOrigin())

  if (!codes)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))

  return Response.json({ data: codes }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getManageTables(request: RouteRequest<'/manage/{slug}/tables'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const data = await managedTables(slug)
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ code: 'missing', message: t('table_management.missing') }, 404)
}

/**
 * A restaurant's promo codes: `GET` lists them, `POST` writes a new one, and
 * `POST .../{id}` switches one on or off, or lists it at checkout.
 */
export async function getManagePromos(request: RouteRequest<'/manage/{slug}/promos'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const data = await managedPromos(slug)
  return data
    ? Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
    : response.json({ message: t('promos.missing_business') }, 404)
}

export async function postManagePromos(request: RouteRequest<'/manage/{slug}/promos'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await addManagedPromo(slug, await request.all())
  return result.ok ? response.json({ data: result.data }, 201) : response.json({ message: result.reason }, result.status)
}

export async function postManagePromo(request: RouteRequest<'/manage/{slug}/promos/{id}'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await updateManagedPromo(slug, Number(request.getParam('id')), await request.all())
  return result.ok ? response.json({ data: result.data }) : response.json({ message: result.reason }, result.status)
}

const merchantConnectHeaders = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }

export async function getManageStripeConnect(request: RouteRequest<'/manage/{slug}/stripe-connect'>) {
  const viewer = await viewerOf(request)
  const merchant = await merchantConnectAccess(viewer, String(request.getParam('slug') ?? ''))
  if (!merchant)
    return refuse(viewer)
  // Operations reads any place's payout account; the public demo operator only the demo's.
  if (!merchant.canOnboard && !await mayActOn(viewer, { business: merchant.id }))
    return demoRefusal()

  return Response.json({ data: await merchantConnectStatus(merchant) }, { headers: merchantConnectHeaders })
}

export async function postManageStripeConnectOnboarding(request: RouteRequest<'/manage/{slug}/stripe-connect/onboarding'>) {
  const viewer = await viewerOf(request)
  const merchant = await merchantConnectAccess(viewer, String(request.getParam('slug') ?? ''))
  if (!merchant?.canOnboard)
    return refuse(viewer)

  const body = await request.all()
  const result = await startMerchantConnect(merchant, body?.resume === true)
  if (result.data)
    return Response.json(result, { headers: merchantConnectHeaders })
  if (result.reason === 'forbidden')
    return refuse(viewer)

  const status = result.reason === 'missing' ? 404 : result.reason === 'unavailable' ? 502 : 409
  return Response.json({ code: result.reason, message: t(`merchant_connect.${result.reason}`) }, {
    status, headers: merchantConnectHeaders,
  })
}

function tableManagementReply(result: { data?: Record<string, unknown>, reason?: string }, success: 200 | 201 = 200) {
  if (!result.reason)
    return response.json(result, success)

  const reason = result.reason
  const status = reason === 'missing' ? 404 : reason === 'invalid' ? 422 : 409
  return response.json({ code: reason, message: t(`table_management.${reason}`) }, status)
}

export async function postManageTables(request: RouteRequest<'/manage/{slug}/tables'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return tableManagementReply(await addManagedTable(slug, await request.all()), 201)
}

export async function postManageTablesBulk(request: RouteRequest<'/manage/{slug}/tables/bulk'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return tableManagementReply(await bulkAddManagedTables(slug, await request.all()), 201)
}

export async function postManageTablesLayout(request: RouteRequest<'/manage/{slug}/tables/layout'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return tableManagementReply(await saveManagedTableLayout(slug, await request.all()))
}

export async function postManageTable(request: RouteRequest<'/manage/{slug}/tables/{id}'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return tableManagementReply(await changeManagedTable(slug, Number(request.getParam('id')), await request.all()))
}

export async function getManageReviewCode(request: RouteRequest<'/manage/{slug}/review-code'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const business = await db.selectFrom('businesses').where('slug', '=', slug)
    .where('is_partner', '=', 1).where('deleted_at', 'is', null).select('name').executeTakeFirst()
  if (!business)
    return response.json({ message: t('review_code.missing') }, 404)

  const url = new URL(reviewPathFor(slug), storefrontOrigin()).href
  const svg = tipamiQrSvg(url, { size: 224, margin: 3 })
  return Response.json({ data: { name: business.name, url, svg } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getManageShares(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'shares.manage'))
    return refuse(viewer)

  const season = await seasonFor(slug)

  if (!season)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))

  return Response.json({ data: season }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postManageSharesPlans(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'shares.manage'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await createCsaPlan(slug, {
    name: body?.name,
    description: body?.description,
    feeds: body?.feeds,
    priceCents: body?.priceCents,
    cadence: body?.cadence,
    dayOfWeek: body?.dayOfWeek,
    offersDelivery: Boolean(body?.offersDelivery),
    isActive: body?.isActive === undefined ? true : Boolean(body.isActive),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return Response.json({ data: result.season, id: result.id }, { status: 201, headers: { 'Cache-Control': 'private, no-store' } })
}

async function validPositiveId(raw: unknown): Promise<number | null> {
  const check = await validateActionPayload({ id: Number(raw) }, { id: 'positive-id' })
  return check.valid ? Number(check.validated.id) : null
}

export async function postManageSharesPlan(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'shares.manage'))
    return refuse(viewer)

  const id = await validPositiveId(request?.getParam?.('id'))
  if (id === null)
    return errorReply(422, 'share_plan_invalid', t('replies.share_plan_invalid'))

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await updateCsaPlan(slug, id, {
    name: body?.name,
    description: body?.description,
    feeds: body?.feeds,
    priceCents: body?.priceCents === undefined ? undefined : Number(body.priceCents),
    cadence: body?.cadence,
    dayOfWeek: body?.dayOfWeek === undefined ? undefined : Number(body.dayOfWeek),
    offersDelivery: body?.offersDelivery === undefined ? undefined : Boolean(body.offersDelivery),
    isActive: body?.isActive === undefined ? undefined : Boolean(body.isActive),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return Response.json({ data: result.season }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getManageDineTabs(request: RouteRequest<'/manage/{slug}/dine-tabs'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return Response.json({ data: await merchantTabs(slug) }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postManageDineTabClose(request: RouteRequest<'/manage/{slug}/dine-tabs/{id}/close'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  return await closeEmptyMerchantTab(slug, Number(request.getParam('id')))
    ? response.json({ data: { closed: true } })
    : response.json({ message: t('merchant_tabs.close_unavailable') }, 409)
}

/** Staff close a share nobody will pay through Tipami. */
export async function postManageDineShareClose(request: RouteRequest<'/manage/{slug}/dine-tabs/{id}/shares/{number}/close'>) {
  const slug = String(request.getParam('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!viewer || !await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const { how } = await readJsonBody(request)
  const check = await validateActionPayload(
    {
      how,
      id: Number(request.getParam('id')),
      number: Number(request.getParam('number')),
    },
    {
      how: 'dine-share-close-mode',
      id: 'positive-id',
      number: 'positive-id',
    },
  )
  if (!check.valid)
    return response.json({ message: t('merchant_tabs.share_unavailable') }, 422)

  const result = await settleShareOutside(
    slug,
    Number(check.validated.id),
    Number(check.validated.number),
    check.validated.how as DineShareCloseMode,
    viewer.id,
  )
  if (result === 'closed' || result === 'paid')
    return response.json({ data: { result } })
  return result === 'provider_unavailable'
    ? errorReply(503, 'provider_unavailable', t('merchant_tabs.share_provider_unavailable'))
    : errorReply(409, result, t(result === 'paying' ? 'merchant_tabs.share_paying' : 'merchant_tabs.share_unavailable'))
}

export async function getManageDinePayments(request: RouteRequest<'/manage/{slug}/dine-payments'>) {
  const viewer = await viewerOf(request)
  const slug = String(request?.getParam?.('slug') ?? '')
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const tab = request.query?.tab
  const tabId = tab === undefined ? undefined : await validPositiveId(tab)
  if (tab !== undefined && tabId === null)
    return response.json({ message: t('dine_refunds.invalid_bill') }, 422)

  return Response.json({ data: await restaurantDinePayments(slug, tabId ?? undefined) }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postManageDinePaymentRefund(request: RouteRequest<'/manage/{slug}/dine-payments/{id}/refund'>) {
  const viewer = await viewerOf(request)
  const slug = String(request?.getParam?.('slug') ?? '')
  if (!viewer || !await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const id = await validPositiveId(request?.getParam?.('id'))
  const state = id !== null ? await requestDineRefund(slug, id, viewer.id) : null
  if (!state)
    return response.json({ message: t('dine_refunds.unavailable') }, 404)
  if (state === 'credited')
    return errorReply(409, 'already_credited', t('dine_refunds.already_credited'))

  return response.json({ data: { state } }, state === 'pending' ? 202 : 200)
}

export async function getManageView(request: any) {
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, String(request?.getParam?.('slug') ?? ''), 'business.manage'))
    return refuse(viewer)

  const view = await manageView(String(request?.getParam?.('slug') ?? ''))

  if (!view)
    return errorReply(404, 'business_not_found', t('replies.business_not_found'))

  return Response.json({ data: view }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function getManageMenuAvailability(request: RouteRequest<'/manage/{slug}/menu-availability'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const data = await menuAvailabilityEditor(slug)
  return Response.json({ data }, { status: data ? 200 : 404, headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postManageMenuAvailability(request: RouteRequest<'/manage/{slug}/menu-availability'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await saveMenuAvailability(slug, await request.all() ?? {})
  if ('reason' in result) {
    const status = { missing: 404, conflict: 409, invalid: 422 }[result.reason]
    const message = t(`menu_availability.${result.reason === 'missing' ? 'failed' : result.reason}`)
    return errorReply(status, result.reason, message, { extra: 'target' in result ? { target: result.target } : {}, headers: privateNoStore })
  }

  return Response.json({ data: result.target }, { headers: privateNoStore })
}

export async function getManageItemEditor(request: RouteRequest<'/manage/{slug}/item-editor'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const rawItem = request.query?.item
  const id = rawItem === undefined ? undefined : await validPositiveId(rawItem)
  if (rawItem !== undefined && id === null)
    return menuItemFailure('missing')

  const data = await menuItemEditor(slug, id ?? undefined)
  return data
    ? Response.json({ data }, { headers: privateNoStore })
    : menuItemFailure('missing')
}

/** The editor's words for each way a menu item change can fail. */
const MENU_ITEM_MESSAGES = {
  archived: 'menu_item.restore_first',
  conflict: 'menu_item.conflict',
  invalid: 'menu_item.invalid',
  invalid_price: 'menu_options.invalid_price',
  missing: 'menu_item.missing',
  section: 'menu_item.invalid_section',
} as const

function menuItemFailure(reason: keyof typeof MENU_ITEM_MESSAGES) {
  const status = reason === 'missing' ? 404 : reason === 'archived' || reason === 'conflict' ? 409 : 422
  return errorReply(status, reason, t(MENU_ITEM_MESSAGES[reason]))
}

function menuItemMutation(result: Awaited<ReturnType<typeof saveMenuItem>>, successStatus: 200 | 201 = 200) {
  return 'id' in result ? response.json({ data: result }, successStatus) : menuItemFailure(result.reason)
}

export async function postManageItems(request: RouteRequest<'/manage/{slug}/items'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const body = await request.all()
  return menuItemMutation(await saveMenuItem(slug, body, { requestId: body?.requestId }), 201)
}

export async function postManageItemDetails(request: RouteRequest<'/manage/{slug}/items/{id}/details'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const id = await validPositiveId(request?.getParam?.('id'))
  if (id === null)
    return menuItemFailure('missing')

  return menuItemMutation(await saveMenuItem(slug, await request.all(), { id }))
}

export async function postManageItemArchive(request: RouteRequest<'/manage/{slug}/items/{id}/archive'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const id = await validPositiveId(request?.getParam?.('id'))
  if (id === null)
    return menuItemFailure('missing')

  const body = await request.all()
  return menuItemMutation(await archiveMenuItem(slug, id, body?.archived))
}

export async function getManageItemOptions(request: RouteRequest<'/manage/{slug}/items/{id}/options'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const data = await readMenuOptions(slug, Number(request?.getParam?.('id')))
  return data
    ? Response.json({ data }, { headers: privateNoStore })
    : menuOptionsFailure('missing')
}

/** The options editor's words for each way saving the groups can fail. */
const MENU_OPTIONS_MESSAGES = {
  choices: 'menu_options.unavailable_choices',
  conflict: 'menu_options.conflict',
  defaults: 'menu_options.invalid_defaults',
  invalid: 'menu_options.invalid',
  missing: 'menu_options.missing',
  price: 'menu_options.invalid_price',
} as const

function menuOptionsFailure(reason: keyof typeof MENU_OPTIONS_MESSAGES) {
  const status = reason === 'missing' ? 404 : reason === 'conflict' ? 409 : 422
  return errorReply(status, reason, t(MENU_OPTIONS_MESSAGES[reason]))
}

export async function postManageItemOptions(request: RouteRequest<'/manage/{slug}/items/{id}/options'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const body = await request.all()
  const result = await saveMenuOptions(slug, Number(request?.getParam?.('id')), body?.revision, body?.groups)
  if (result.reason)
    return menuOptionsFailure(result.reason)
  return response.json(result)
}

export async function postManageItem(request: any) {
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, String(request?.getParam?.('slug') ?? ''), 'business.manage'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await updateItem(
    String(request?.getParam?.('slug') ?? ''),
    Number(request?.getParam?.('id') ?? 0),
    {
      priceCents: body?.priceCents === undefined ? undefined : Number(body.priceCents),
      description: body?.description === undefined ? undefined : String(body.description),
      isAvailable: body?.isAvailable === undefined ? undefined : Boolean(body.isAvailable),
      expectedPriceCents: body?.expectedPriceCents,
    },
  )

  if (!result.ok) {
    if (result.conflict)
      return response.json({ code: 'menu_price_conflict', message: result.reason, data: { item: result.conflict } }, 409)
    return response.json({ message: result.reason }, 422)
  }

  return response.json({ data: result })
}

export async function postManageHours(request: RouteRequest<'/manage/{slug}/hours'>) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)
  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const result = await updateHours(slug, await request.all() ?? {})
  if ('reason' in result) {
    const status = { missing: 404, conflict: 409, invalid: 422, overlap: 422 }[result.reason]
    const message = t(`manage.hours_${result.reason === 'missing' ? 'failed' : result.reason}`)
    return errorReply(status, result.reason, message, { extra: 'day' in result ? { day: result.day } : {}, headers: privateNoStore })
  }

  return Response.json({ data: { ok: true, day: result.day } }, { headers: privateNoStore })
}

export async function postManageFulfilment(request: any) {
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, String(request?.getParam?.('slug') ?? ''), 'business.manage'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await updateFulfilment(String(request?.getParam?.('slug') ?? ''), {
    delivery: body?.delivery === undefined ? undefined : Boolean(body.delivery),
    pickup: body?.pickup === undefined ? undefined : Boolean(body.pickup),
    dineIn: body?.dineIn === undefined ? undefined : Boolean(body.dineIn),
    selfDelivery: typeof body?.selfDelivery === 'boolean' ? body.selfDelivery : undefined,
  })

  if (!result.ok)
    return response.json({ message: result.reason, code: result.code }, 422)

  return response.json({ data: { ok: true } })
}

export async function postManageProfile(request: any) {
  const slug = String(request?.getParam?.('slug') ?? '')
  const viewer = await viewerOf(request)

  if (!await canActOnBusiness(viewer, slug, 'business.manage'))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await updateKitchenProfile(slug, {
    prepTimeMinutes: body?.prepTimeMinutes === undefined ? undefined : Number(body.prepTimeMinutes),
    deliveryRadiusMeters: body?.deliveryRadiusMeters === undefined ? undefined : Number(body.deliveryRadiusMeters),
  })

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return Response.json({ data: { ok: true, prepTimeMinutes: result.prepTimeMinutes, deliveryRadiusMeters: result.deliveryRadiusMeters } }, { headers: { 'Cache-Control': 'private, no-store' } })
}
