import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { dispatchAsync } from '@stacksjs/events'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { recordCsaBoxHandoff } from '../Csa/boxes'
import { openCourierStops } from '../Courier/console'
import { t } from '../Locale/translate'
import { stampDelivered } from '../Order/handoff'
import { publishTrackingChange } from '../Order/tracking-stream'
import { dispatchReadyDeliveries } from './dispatch'
import { verifyDropoffPin } from './phone-mask'

export type StopAction = 'start' | 'complete' | 'fail'

export function isStopAction(value: string): value is StopAction {
  return value === 'start' || value === 'complete' || value === 'fail'
}

/** What the courier sent with the action: the handover PIN, a note, or why a stop failed. */
export interface StopInput {
  pin?: unknown
  dropoffPin?: unknown
  notes?: unknown
  reason?: unknown
}

/** Why a stop could not move on, as a client branches on it. */
export type StopRefusalCode = 'pickup_required' | 'stop_underway' | 'stop_not_found' | 'stop_not_started' | 'stop_reason_required' | 'handover_pin_locked' | 'handover_pin_invalid'

/**
 * How advancing a stop went. `not_current` means the stop is not this
 * courier's next one, which the caller answers as a refusal.
 */
export type StopTransition =
  | { ok: true, stop: unknown }
  | { ok: false, refused: 'not_current' }
  | { ok: false, status: 404 | 422, message: string, code: StopRefusalCode }

interface Outcome {
  transition: StopTransition
  orderId?: unknown
  dispatch: boolean
  delivered?: boolean
}

/**
 * Advance one of a courier's stops: start it, complete it, or fail it.
 *
 * These wrap the framework's own tracking functions, which own the order
 * status, the events and the pickup-versus-dropoff distinction. The checks and
 * the write run in one BEGIN IMMEDIATE transaction, so two taps cannot both
 * pass the "is this the current stop" check. Repeating a completed or failed
 * stop answers the stop again rather than an error, which is what a retried
 * request from a phone on a bad network needs.
 *
 * After the commit: a completed dropoff fires `order:delivered` (the rewards a
 * delivery earns), a finished route frees the courier for the next dispatch,
 * and the buyer's tracking page is told.
 */
export async function advanceCourierStop(courierId: number, stopId: number, action: StopAction, input: StopInput): Promise<StopTransition> {
  const { shippings } = await import('@stacksjs/commerce')
  const { tracking } = shippings

  const result: Outcome = await db.transaction(async (): Promise<Outcome> => {
    if (action !== 'start') {
      const [previous] = await db.unsafe(`
        SELECT stop.* FROM delivery_stops AS stop
        JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
        WHERE stop.id = ? AND route.courier_id = ? AND stop.status = ?
      `, [stopId, courierId, action === 'complete' ? 'completed' : 'failed']).execute() as Array<Record<string, unknown>>

      if (previous)
        return { transition: { ok: true, stop: previous }, dispatch: false }
    }

    const [current] = await openCourierStops(courierId)
    if (!current || current.id !== stopId)
      return { transition: { ok: false, refused: 'not_current' }, dispatch: false }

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
        return { transition: { ok: false, status: 422, code: 'pickup_required', message: t('courier.pickup_required') }, dispatch: false }
    }

    if (action === 'start') {
      if (current.status !== 'pending')
        return { transition: { ok: false, status: 422, code: 'stop_underway', message: t('replies.stop_underway') }, dispatch: false }

      const stop = await tracking.startStop(stopId)
      if (!stop)
        return { transition: { ok: false, status: 404, code: 'stop_not_found', message: t('replies.stop_not_found') }, dispatch: false }

      // Tracking pings can update the ETA once the courier sets off on the pickup.
      if (current.type === 'pickup')
        await tracking.startRoute(routeId)

      return { transition: { ok: true, stop }, orderId: current.order_id, dispatch: false }
    }

    if (action === 'complete') {
      if (current.status === 'pending')
        return { transition: { ok: false, status: 422, code: 'stop_not_started', message: t('replies.stop_not_started') }, dispatch: false }

      if (current.type === 'dropoff' && current.order_id != null) {
        const pinCheck = await verifyDropoffPin(Number(current.order_id), input.pin ?? input.dropoffPin)
        if (!pinCheck.ok)
          return { transition: { ok: false, status: 422, code: pinCheck.locked ? 'handover_pin_locked' : 'handover_pin_invalid', message: pinCheck.reason ?? t('replies.dropoff_pin_invalid') }, dispatch: false }
      }

      const stop = await tracking.completeStop(stopId, String(input.notes ?? '') || undefined)
      if (!stop)
        return { transition: { ok: false, status: 404, code: 'stop_not_found', message: t('replies.stop_not_found') }, dispatch: false }
      if (current.type === 'dropoff' && current.order_id != null) {
        await recordCsaBoxHandoff(Number(current.order_id))
        await stampDelivered(Number(current.order_id))
      }

      return {
        transition: { ok: true, stop },
        orderId: current.order_id,
        dispatch: current.type === 'dropoff',
        delivered: current.type === 'dropoff' && current.order_id != null,
      }
    }

    const reasonCheck = await validateActionPayload(
      { reason: input.reason },
      { reason: 'trimmed-text:1,240' },
    )
    if (!reasonCheck.valid)
      return { transition: { ok: false, status: 422, code: 'stop_reason_required', message: t('courier.stop_reason_required') }, dispatch: false }
    const reason = String(reasonCheck.validated.reason)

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
      return { transition: { ok: false, status: 404, code: 'stop_not_found', message: t('replies.stop_not_found') }, dispatch: false }

    return { transition: { ok: true, stop }, orderId: current.order_id, dispatch: true }
  }, sqliteWriteOptions())

  // The rewards a delivery earns run once the dropoff has committed.
  if (result.delivered && result.orderId != null) {
    const delivered = await db.selectFrom('orders').where('id', '=', Number(result.orderId))
      .select(['business_id', 'subtotal_cents', 'status']).executeTakeFirst()
    if (delivered?.status === 'DELIVERED' && delivered.business_id != null)
      await dispatchAsync('order:delivered', { orderId: Number(result.orderId), businessId: Number(delivered.business_id), subtotalCents: Number(delivered.subtotal_cents ?? 0) })
  }

  if (result.dispatch)
    await dispatchReadyDeliveries()

  await publishTrackingChange(result.orderId == null ? null : Number(result.orderId))
  return result.transition
}
