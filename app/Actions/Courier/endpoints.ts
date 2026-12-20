import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { dispatchAsync } from '@stacksjs/events'
import { response } from '@stacksjs/router'
import { publishTrackingChange } from '../Order/tracking-stream'
import { stampDelivered } from '../Order/handoff'
import { courierThread, sendCourierMessage } from '../Order/messages'
import { addDropoffPhoto } from '../Order/photos'
import { allCouriers, consoleFor, openCourierStops, setCourierVehicleModel, setCourierVehicleType, setShift } from './console'
import { acceptCourierInvitation, previewCourierInvitation } from './invitations'
import { isCourierVehicleType } from './vehicle-type'
import { courierPingBatchLimit, recordBatch, recordPing } from './pings'
import { dispatchReadyDeliveries, respondToDeliveryOffer } from '../Delivery/dispatch'
import { verifyDropoffPin } from '../Delivery/phone-mask'
import { can, courierFor } from '../Account/access'
import { demoOnly, mayActOn } from '../Account/demo-scope'
import { t } from '../Locale/translate'
import { recordCsaBoxHandoff } from '../Csa/boxes'
import { courierConnectStatus, startCourierConnectOnboarding } from './connect'
import { courierStripeTransferTotals } from './transfer'
import { isOfferDeviceId, offerDevicePlatform, registerCourierOfferDevice, revokeCourierOfferDevice, revokeOfferDeviceById } from './offer-notifications'
import { courierOfferPushConfigured } from '../Notify/dispatch'
import { readJsonBody, uploadedPhoto } from '../Request/body'
import { isThisCourier, viewerOf } from '../Request/identity'
import { demoRefusal, privateNoStore, refuse } from '../Request/replies'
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
    return response.json({ message: 'No such courier.' }, 404)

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

  if (!isCourierVehicleType(body?.vehicleType))
    return response.json({ message: t('courier.vehicle_required') }, 422)

  if (!await setCourierVehicleType(id, viewer.id, body.vehicleType))
    return response.json({ message: t('courier.no_such_courier') }, 404)

  return response.json({ data: { vehicleType: body.vehicleType } })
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
  const result = await sendCourierMessage(id, Number(request.getParam('orderId')), body?.body)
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
  if (typeof body?.accept !== 'boolean')
    return response.json({ message: 'Choose whether to accept or decline this offer.' }, 422)

  const result = await respondToDeliveryOffer(offerId, courier.id, body.accept)
  if (!result)
    return response.json({ message: 'Delivery offer not found.' }, 404)

  if (!result.ok)
    return response.json({ message: result.reason }, 409)

  await publishTrackingChange(result.orderId)
  return response.json({ data: { accepted: body.accept } })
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

  if (!['start', 'complete', 'fail'].includes(action))
    return response.json({ message: 'Action must be start, complete or fail.' }, 422)

  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const { shippings } = await import('@stacksjs/commerce')
  const { tracking } = shippings

  const result = await db.transaction(async () => {
    if (action !== 'start') {
      const [previous] = await db.unsafe(`
        SELECT stop.* FROM delivery_stops AS stop
        JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
        WHERE stop.id = ? AND route.courier_id = ? AND stop.status = ?
      `, [stopId, courier.id, action === 'complete' ? 'completed' : 'failed']).execute() as Array<Record<string, unknown>>

      if (previous)
        return { reply: response.json({ data: previous }), dispatch: false }
    }

    const [current] = await openCourierStops(courier.id)
    if (!current || current.id !== stopId)
      return { reply: refuse(viewer), dispatch: false }

    const routeId = Number(current.delivery_route_id)
    if (current.type === 'dropoff' && action !== 'fail' && current.order_id != null) {
      const incompletePickup = await db.selectFrom('delivery_stops')
        .where('delivery_route_id', '=', routeId)
        .where('order_id', '=', Number(current.order_id))
        .where('type', '=', 'pickup')
        .where('status', '<>', 'completed')
        .select('id')
        .executeTakeFirst()

      if (incompletePickup)
        return { reply: response.json({ message: t('courier.pickup_required') }, 422), dispatch: false }
    }

    if (action === 'start') {
      if (current.status !== 'pending')
        return { reply: response.json({ message: 'This stop is already underway.' }, 422), dispatch: false }

      const stop = await tracking.startStop(stopId)
      if (!stop)
        return { reply: response.json({ message: 'No such stop.' }, 404), dispatch: false }

      // Tracking pings can update the ETA once the courier sets off on the pickup.
      if (current.type === 'pickup')
        await tracking.startRoute(routeId)

      return { reply: response.json({ data: stop }), orderId: current.order_id, dispatch: false }
    }

    if (action === 'complete') {
      if (current.status === 'pending')
        return { reply: response.json({ message: 'Start the stop before completing it.' }, 422), dispatch: false }

      if (current.type === 'dropoff' && current.order_id != null) {
        const pinCheck = await verifyDropoffPin(Number(current.order_id), body?.pin ?? body?.dropoffPin)
        if (!pinCheck.ok)
          return { reply: response.json({ code: pinCheck.locked ? 'handover_pin_locked' : 'handover_pin_invalid', message: pinCheck.reason ?? 'Invalid dropoff PIN.' }, 422), dispatch: false }
      }

      const stop = await tracking.completeStop(stopId, String(body?.notes ?? '') || undefined)
      if (!stop)
        return { reply: response.json({ message: 'No such stop.' }, 404), dispatch: false }
      if (current.type === 'dropoff' && current.order_id != null) {
        await recordCsaBoxHandoff(Number(current.order_id))
        await stampDelivered(Number(current.order_id))
      }

      return {
        reply: response.json({ data: stop }),
        orderId: current.order_id,
        dispatch: current.type === 'dropoff',
        delivered: current.type === 'dropoff' && current.order_id != null,
      }
    }

    const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
    if (!reason || reason.length > 240)
      return { reply: response.json({ message: t('courier.stop_reason_required') }, 422), dispatch: false }

    if (current.type === 'pickup' && current.order_id != null) {
      await db.updateTable('delivery_stops').set({ status: 'skipped' })
        .where('delivery_route_id', '=', routeId)
        .where('order_id', '=', Number(current.order_id))
        .where('type', '=', 'dropoff')
        .where('status', '=', 'pending')
        .execute()
    }

    const stop = await tracking.failStop(stopId, reason)
    if (!stop)
      return { reply: response.json({ message: 'No such stop.' }, 404), dispatch: false }

    return { reply: response.json({ data: stop }), orderId: current.order_id, dispatch: true }
  }, sqliteWriteOptions())

  // The rewards a delivery earns run once the dropoff has committed.
  if ('delivered' in result && result.delivered && result.orderId != null) {
    const delivered = await db.selectFrom('orders').where('id', '=', Number(result.orderId))
      .select(['business_id', 'subtotal_cents', 'status']).executeTakeFirst()
    if (delivered?.status === 'DELIVERED' && delivered.business_id != null)
      await dispatchAsync('order:delivered', { orderId: Number(result.orderId), businessId: Number(delivered.business_id), subtotalCents: Number(delivered.subtotal_cents ?? 0) })
  }

  if (result.dispatch)
    await dispatchReadyDeliveries()

  await publishTrackingChange(result.orderId == null ? null : Number(result.orderId))
  return result.reply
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
  if (!platform || !isOfferDeviceId(deviceId) || typeof token !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_:-]{15,511}$/.test(token))
    return response.json({ message: 'Invalid courier notification device.' }, 422)
  const language = locale === 'de' || locale === 'nl' ? locale : 'en'
  const registered = await registerCourierOfferDevice({ userId: viewer.id, courierId, deviceId: deviceId.toLowerCase() }, token, language, platform)
  return registered ? response.json({ data: { ok: true } }) : response.json({ message: 'Device registration is unavailable.' }, 409)
}

export async function postCourierOfferNotificationsUnsubscribe(request: any) {
  const courierId = Number(request.getParam('id'))
  const viewer = await viewerOf(request)
  if (!viewer || !await isThisCourier(viewer, courierId))
    return refuse(viewer)

  const { deviceId, platform: requested } = await readJsonBody(request)
  const platform = offerDevicePlatform(requested)
  if (!platform || !isOfferDeviceId(deviceId))
    return response.json({ message: 'Invalid courier notification device.' }, 422)
  const revoked = await revokeCourierOfferDevice({ userId: viewer.id, courierId, deviceId: deviceId.toLowerCase() }, platform)
  return revoked ? response.json({ data: { ok: true } }) : response.json({ message: 'Device registration is unavailable.' }, 409)
}

// A phone turns off the offer alerts it was left with after an offline
// sign-out: the random device ID is its proof (revokeOfferDeviceById).
export async function postOfferDeviceRevoke(request: any) {
  const deviceId = String(request.getParam('deviceId') ?? '')
  if (!isOfferDeviceId(deviceId))
    return response.json({ message: 'Invalid courier notification device.' }, 422)
  await revokeOfferDeviceById(deviceId.toLowerCase())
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
