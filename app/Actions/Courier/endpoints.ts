import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { schema } from '@stacksjs/validation'
import { publishTrackingChange } from '../Order/tracking-stream'
import { courierThread, sendCourierMessage } from '../Order/messages'
import { addDropoffPhoto } from '../Order/photos'
import { allCouriers, consoleFor, setCourierVehicleModel, setCourierVehicleType, setShift } from './console'
import { acceptCourierInvitation, previewCourierInvitation } from './invitations'
import type { CourierVehicleType } from './vehicle-type'
import { courierPingBatchLimit, recordBatch, recordPing } from './pings'
import { respondToDeliveryOffer } from '../Delivery/dispatch'
import { can, courierFor } from '../Account/access'
import { demoOnly, mayActOn } from '../Account/demo-scope'
import { t } from '../Locale/translate'
import { courierConnectStatus, startCourierConnectOnboarding } from './connect'
import { courierStripeTransferTotals } from './transfer'
import { offerDevicePlatform, registerCourierOfferDevice, revokeCourierOfferDevice, revokeOfferDeviceById } from './offer-notifications'
import { courierOfferPushConfigured } from '../Notify/dispatch'
import { readJsonBody, uploadedPhoto } from '../Request/body'
import { isThisCourier, viewerOf } from '../Request/identity'
import { demoRefusal, errorReply, privateNoStore, refuse } from '../Request/replies'
import { advanceCourierStop } from '../Delivery/advance-stop'
import type { StopAction } from '../Delivery/advance-stop'
import type { RouteRequest } from '../Request/route-request'

/**
 * The courier console.
 *
 * `GET /api/courier/{id}/console` and `GET /api/couriers-list`
 *
 * A courier is a person rather than a business, so this resolves through
 * `couriers.user_id` rather than a team: the id in the path must be the
 * courier the caller is. The roster stays available to operations, which is
 * the one caller with a reason to see couriers it is not.
 */
export async function getCouriersList(request: any) {
  const viewer = await viewerOf(request)

  if (!can(viewer, 'earnings.read.all'))
    return refuse(viewer)

  return response.json({ data: await demoOnly(viewer, await allCouriers(), courier => ({ courier: courier.id })) })
}

export async function getCourierConsole(request: any) {
  const id = Number(request?.getParam?.('id') ?? request?.params?.id ?? 0)
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const data = await consoleFor(id)

  if (!data)
    return errorReply(404, 'courier_not_found', t('replies.courier_not_found'))

  return Response.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } })
}

/**
 * `POST /api/courier/{id}/vehicle` - what kind of vehicle it is, which picks
 * the route a buyer is shown, or `vehicleModel`, the words a buyer will look
 * for at the kerb.
 */
export async function postCourierVehicle(request: RouteRequest<'/courier/{id}/vehicle'>) {
  const id = Number(request.getParam('id'))
  const viewer = await viewerOf(request)

  if (!viewer || !await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = await request.all()
  if (typeof body?.vehicleModel === 'string' && body.vehicleType === undefined) {
    const vehicleModel = await setCourierVehicleModel(id, viewer.id, body.vehicleModel)
    return vehicleModel === null
      ? response.json({ message: t('courier.no_such_courier') }, 404)
      : response.json({ data: { vehicleModel } })
  }

  const vehicleCheck = await validateActionPayload(
    { vehicleType: body?.vehicleType },
    { vehicleType: 'courier-vehicle-type' },
  )
  if (!vehicleCheck.valid)
    return response.json({ message: t('courier.vehicle_required') }, 422)

  const vehicleType = vehicleCheck.validated.vehicleType as CourierVehicleType
  if (!await setCourierVehicleType(id, viewer.id, vehicleType))
    return response.json({ message: t('courier.no_such_courier') }, 404)

  return response.json({ data: { vehicleType } })
}

/**
 * The courier's proof of where they left it.
 *
 * `POST /api/courier/{id}/stops/{stopId}/photo`, one file in the field
 * `photo`, for the drop-off they are serving.
 */
export async function postCourierStopPhoto(request: any) {
  const id = Number(request.getParam('id'))
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const result = await addDropoffPhoto(id, Number(request.getParam('stopId')), (await uploadedPhoto(request)).bytes)

  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateNoStore })
    : Response.json({ message: result.reason, code: result.code }, { status: result.status, headers: privateNoStore })
}

/** The courier's side of the thread with the buyer of an order they are carrying. */
export async function getCourierOrderMessages(request: any) {
  const id = Number(request.getParam('id'))
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const result = await courierThread(id, Number(request.getParam('orderId')))
  return result.ok
    ? Response.json({ data: result.data }, { headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

export async function postCourierOrderMessages(request: any) {
  const id = Number(request.getParam('id'))
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await sendCourierMessage(id, Number(request.getParam('orderId')), body?.body, body?.key)
  return result.ok
    ? Response.json({ data: result.data }, { status: 201, headers: privateNoStore })
    : Response.json({ message: result.reason }, { status: result.status, headers: privateNoStore })
}

/** `POST /api/courier/{id}/shift` */
export async function postCourierShift(request: any) {
  const id = Number(request?.getParam?.('id') ?? request?.params?.id ?? 0)
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await setShift(id, Boolean(body?.online))

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { status: result.status } })
}

/** `POST /api/delivery-offers/{id}/respond` */
export async function postDeliveryOfferRespond(request: any) {
  const offerId = Number(request?.getParam?.('id') ?? request?.params?.id ?? 0)
  const viewer = await viewerOf(request)
  const courier = await courierFor(viewer)

  if (!courier)
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const decisionCheck = await validateActionPayload(
    { accept: body?.accept },
    { accept: { rule: schema.boolean().required() } },
  )
  if (!decisionCheck.valid)
    return errorReply(422, 'offer_decision_required', t('replies.offer_decision_required'))

  const accept = Boolean(decisionCheck.validated.accept)
  const result = await respondToDeliveryOffer(offerId, courier.id, accept)
  if (!result)
    return errorReply(404, 'offer_not_found', t('replies.offer_not_found'))

  if (!result.ok)
    return response.json({ message: result.reason }, 409)

  await publishTrackingChange(result.orderId)
  return response.json({ data: { accepted: accept } })
}

/**
 * Advance a stop.
 *
 * `POST /api/courier/stops/{id}/{action}` where action is start, complete or
 * fail. These wrap the framework's own tracking functions, which own the order
 * status, the events and the pickup-versus-dropoff distinction.
 */
export async function postCourierStopAction(request: any) {
  const stopId = Number(request?.getParam?.('id') ?? 0)
  const action = String(request?.getParam?.('action') ?? '')
  const viewer = await viewerOf(request)
  const courier = await courierFor(viewer)

  if (!courier)
    return refuse(viewer)

  const actionCheck = await validateActionPayload({ action }, { action: 'stop-action' })
  if (!actionCheck.valid)
    return errorReply(422, 'stop_action_invalid', t('replies.stop_action_invalid'))

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await advanceCourierStop(courier.id, stopId, actionCheck.validated.action as StopAction, body ?? {})

  if (result.ok)
    return response.json({ data: result.stop })
  if ('refused' in result)
    return refuse(viewer)
  return errorReply(result.status, result.code, result.message)
}

function invitationReply(result: { data?: unknown, reason?: string }) {
  const { reason } = result
  if (!reason)
    return Response.json(result, { headers: privateNoStore })

  const status = reason === 'wrong_account' ? 403 : reason === 'expired' ? 410 : reason === 'market_unavailable' ? 409 : reason === 'vehicle_required' ? 422 : 404
  const message = reason === 'vehicle_required' ? t('courier.vehicle_required') : t(`courier_invitation.${reason}`)
  return Response.json({ code: reason, message }, { status, headers: privateNoStore })
}

export async function postCourierInvitationPreview(request: RouteRequest<'/courier-invitation/preview'>) {
  const viewer = await viewerOf(request)
  if (!viewer)
    return refuse(viewer)

  const body = await request.all()
  return invitationReply(await previewCourierInvitation(body?.challenge, viewer))
}

export async function postCourierInvitationAccept(request: RouteRequest<'/courier-invitation/accept'>) {
  const viewer = await viewerOf(request)
  if (!viewer)
    return refuse(viewer)

  const body = await request.all()
  return invitationReply(await acceptCourierInvitation(body?.challenge, viewer, body?.vehicleType))
}

/**
 * Courier positions.
 *
 * `POST /api/courier/{id}/ping` for a live fix, `/pings` for a batch recorded
 * while the phone had no signal. The newest fix can advance the route
 * through the framework. Earlier fixes retain their original timestamp.
 *
 * The courier ID must match the account sharing its position.
 */
export async function postCourierPing(request: any) {
  const id = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const result = await recordPing(id, {
    latitude: Number(body?.latitude),
    longitude: Number(body?.longitude),
    accuracy: body?.accuracy === undefined ? undefined : Number(body.accuracy),
    speed: body?.speed === undefined ? undefined : Number(body.speed),
    heading: body?.heading == null ? undefined : Number(body.heading),
    recordedAt: body?.recordedAt == null ? undefined : Number(body.recordedAt),
  })

  // `serverTime` (and `clockSkewMs`) on every answer: see the clock contract
  // in app/Actions/Courier/pings.ts.
  if (!result.ok)
    return response.json({ message: t(`courier_ping.${result.code}`), code: result.code, serverTime: result.serverTime }, 422)

  const { ok, ...clock } = result
  return response.json({ data: { ok, ...clock } })
}

export async function postCourierPings(request: any) {
  const id = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)

  if (!await isThisCourier(viewer, id))
    return refuse(viewer)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const positions = Array.isArray(body?.positions) ? body.positions : []

  if (positions.length === 0)
    return response.json({ message: t('courier_ping.empty_batch'), code: 'empty_batch' }, 422)

  if (positions.length > courierPingBatchLimit)
    return response.json({ message: t('courier_ping.batch_too_large', { count: courierPingBatchLimit }), code: 'batch_too_large', limit: courierPingBatchLimit }, 413)

  const result = await recordBatch(id, positions)

  return response.json({ data: result })
}

export async function getCourierOfferNotifications(request: any) {
  const courierId = Number(request.getParam('id'))
  const viewer = await viewerOf(request)
  if (!viewer || !await isThisCourier(viewer, courierId))
    return refuse(viewer)

  return Response.json({ data: { configured: await courierOfferPushConfigured() } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postCourierOfferNotifications(request: any) {
  const courierId = Number(request.getParam('id'))
  const viewer = await viewerOf(request)
  if (!viewer || !await isThisCourier(viewer, courierId))
    return refuse(viewer)

  const { deviceId, token, locale, platform: requested } = await readJsonBody(request)
  const platform = offerDevicePlatform(requested)
  const deviceCheck = typeof deviceId === 'string' && deviceId.trim() === deviceId
    ? await validateActionPayload(
        { deviceId, token },
        { deviceId: 'uuid:4', token: 'push-device-token' },
      )
    : { valid: false as const, validated: {} as Record<string, unknown> }
  if (!platform || !deviceCheck.valid)
    return errorReply(422, 'device_invalid', t('replies.device_invalid'))
  const language = locale === 'de' || locale === 'nl' ? locale : 'en'
  const registered = await registerCourierOfferDevice(
    { userId: viewer.id, courierId, deviceId: String(deviceCheck.validated.deviceId) },
    String(deviceCheck.validated.token),
    language,
    platform,
  )
  return registered ? response.json({ data: { ok: true } }) : errorReply(409, 'device_unavailable', t('replies.device_unavailable'))
}

export async function postCourierOfferNotificationsUnsubscribe(request: any) {
  const courierId = Number(request.getParam('id'))
  const viewer = await viewerOf(request)
  if (!viewer || !await isThisCourier(viewer, courierId))
    return refuse(viewer)

  const { deviceId, platform: requested } = await readJsonBody(request)
  const platform = offerDevicePlatform(requested)
  const deviceCheck = typeof deviceId === 'string' && deviceId.trim() === deviceId
    ? await validateActionPayload({ deviceId }, { deviceId: 'uuid:4' })
    : { valid: false as const, validated: {} as Record<string, unknown> }
  if (!platform || !deviceCheck.valid)
    return errorReply(422, 'device_invalid', t('replies.device_invalid'))
  const revoked = await revokeCourierOfferDevice(
    { userId: viewer.id, courierId, deviceId: String(deviceCheck.validated.deviceId) },
    platform,
  )
  return revoked ? response.json({ data: { ok: true } }) : errorReply(409, 'device_unavailable', t('replies.device_unavailable'))
}

// A phone turns off the offer alerts it was left with after an offline
// sign-out: the random device ID is its proof (revokeOfferDeviceById).
export async function postOfferDeviceRevoke(request: any) {
  const deviceId = String(request.getParam('deviceId') ?? '')
  const deviceCheck = deviceId.trim() === deviceId
    ? await validateActionPayload({ deviceId }, { deviceId: 'uuid:4' })
    : { valid: false as const, validated: {} as Record<string, unknown> }
  if (!deviceCheck.valid)
    return errorReply(422, 'device_invalid', t('replies.device_invalid'))
  await revokeOfferDeviceById(String(deviceCheck.validated.deviceId))
  return response.json({ data: { ok: true } })
}

export async function getCourierConnect(request: any) {
  const courierId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)
  const ownAccount = await isThisCourier(viewer, courierId)
  if (!viewer || !(ownAccount || can(viewer, 'couriers.manage')))
    return refuse(viewer)
  // Operations reads any courier's payout account; the public demo operator only a seeded courier's.
  if (!ownAccount && !await mayActOn(viewer, { courier: courierId }))
    return demoRefusal()
  const status = await courierConnectStatus(courierId)
  const transfers = await courierStripeTransferTotals(courierId)
  return Response.json({ data: { ...status, transfers } }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export async function postCourierConnect(request: any) {
  const courierId = Number(request?.getParam?.('id') ?? 0)
  const viewer = await viewerOf(request)
  if (!viewer || !await isThisCourier(viewer, courierId))
    return refuse(viewer)
  const { resume } = await readJsonBody(request)
  const res = await startCourierConnectOnboarding(courierId, viewer.id, undefined, { resume: resume === true })
  const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }
  return res.ok ? Response.json({ data: res }, { headers }) : Response.json({ message: res.reason }, { status: 422, headers })
}
