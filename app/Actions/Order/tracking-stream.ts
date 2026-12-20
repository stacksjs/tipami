import { db } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { createBroadcastHub, createBroadcastResponse, emit, getServer } from '@stacksjs/realtime'
import { trackingPosition } from './api'

/**
 * The two events on an order's tracking channel.
 *
 * `order:changed` carries nothing: something about the order changed, and a
 * page reads `/api/orders/track` again. `order:position` carries a
 * `TrackingPosition` (the courier on the map, the road leg, the estimate),
 * sent for each new fix of the courier, so a page moves the courier in place
 * rather than re-reading the whole order every few seconds.
 */
const orderChanged = 'order:changed'
const orderPosition = 'order:position'

export function newTrackingCode(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 24)
}

function trackingChannel(orderId: number): string {
  return `private-order.${orderId}.tracking`
}

/*
 * Stream caps, counted in this process. That is the whole count because one
 * process serves them: production runs a single web server (config/cloud.ts,
 * `instances: 1`, one `buddy serve`), and an event stream can only live in
 * the process that serves it, since `emit` reaches only that process's
 * streams. Queue workers and the scheduler run as their own processes but
 * serve no streams. `reusePort` lets the outgoing and incoming servers
 * overlap for the seconds of a deploy, when the cap is briefly twice this.
 * More web processes would need these counts, and the hub, in shared state.
 */
const MAX_SSE_PER_TOKEN = 10
const MAX_SSE_TOTAL = 500
let activeSseTotal = 0
const activeSseByToken = new Map<string, number>()

export async function trackOrderChanges(token: string, signal: AbortSignal): Promise<Response | null> {
  if (!/^[a-f0-9]{24}$/.test(token))
    return null

  const tokenCount = activeSseByToken.get(token) ?? 0
  if (tokenCount >= MAX_SSE_PER_TOKEN || activeSseTotal >= MAX_SSE_TOTAL)
    return new Response(JSON.stringify({ message: 'Too many active tracking streams.' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '10' } })

  const order = await db.selectFrom('orders').where('tracking_token', '=', token).select('id').executeTakeFirst()
  if (!order)
    return null

  const orderId = Number(order.id)
  activeSseTotal++
  activeSseByToken.set(token, tokenCount + 1)
  let released = false
  const release = () => {
    if (released)
      return
    released = true
    activeSseTotal = Math.max(0, activeSseTotal - 1)
    const next = (activeSseByToken.get(token) ?? 1) - 1
    if (next <= 0)
      activeSseByToken.delete(token)
    else
      activeSseByToken.set(token, next)
  }
  if (signal.aborted) {
    release()
    return null
  }
  signal.addEventListener('abort', release, { once: true })

  createBroadcastHub()
  const stream = await createBroadcastResponse({
    channels: [trackingChannel(orderId)],
    authorize: async () => Boolean(await db.selectFrom('orders')
      .where('id', '=', orderId).where('tracking_token', '=', token).select('id').executeTakeFirst()),
    heartbeatMs: 8000,
    signal,
  }).catch((error) => {
    release()
    throw error
  })

  stream.headers.set('Cache-Control', 'private, no-store, no-transform')
  return stream
}

/**
 * Notify after a write commits. The tracking endpoint remains the source of customer-visible data.
 *
 * Awaited by every caller: queueing the lock screen's push reads the
 * database, and work left running behind a request that has already answered
 * is work nobody is waiting for when it fails.
 */
export async function publishTrackingChange(orderId: number | null | undefined): Promise<void> {
  if (!orderId)
    return
  if (getServer())
    emit(trackingChannel(orderId), orderChanged)
  // An open page hears the line above. A locked phone is told through Apple.
  await queueActivityPush(orderId)
}

/** How long a queued push waits before it reads the order, so a burst of changes is one push. */
const ACTIVITY_PUSH_DELAY_SECONDS = 2

/**
 * Orders with a push already queued and not yet due: order id to the moment it runs.
 *
 * Per process, deliberately. Courier pings, the burst this exists for, all
 * arrive at the one web process. A queue worker that changes the same order
 * in the same two seconds can queue a second push; the job reads the order
 * when it runs, so that costs one repeated push, never a wrong one.
 */
const activityPushDue = new Map<number, number>()

/**
 * Queue telling an order's Live Activities where it is now.
 *
 * A courier's position changes an order every few seconds, and the job reads
 * the order when it runs, not when it was queued. So one that is already
 * waiting covers every change made before it runs, and nothing more is
 * queued until then. An order no phone follows costs one indexed query.
 */
export async function queueActivityPush(orderId: number, now = Date.now()): Promise<boolean> {
  const due = activityPushDue.get(orderId)
  if (due !== undefined && now < due)
    return false

  try {
    const followed = await db.selectFrom('order_activity_tokens').where('order_id', '=', orderId).select('id').executeTakeFirst()
    if (!followed)
      return false

    if (activityPushDue.size > 500) {
      for (const [id, at] of activityPushDue) {
        if (at <= now)
          activityPushDue.delete(id)
      }
    }
    activityPushDue.set(orderId, now + ACTIVITY_PUSH_DELAY_SECONDS * 1000)
    await storeJob('PushOrderActivity', {
      queue: 'order-activity',
      payload: { orderId },
      delay: ACTIVITY_PUSH_DELAY_SECONDS,
      maxTries: 3,
      backoff: [5, 30],
    })
    return true
  }
  catch {
    // A lock screen that is a change behind must never fail the change itself.
    activityPushDue.delete(orderId)
    return false
  }
}

async function orderOfStop(stopId: number | null | undefined): Promise<number | null> {
  if (!stopId)
    return null
  const stop = await db.selectFrom('delivery_stops').where('id', '=', stopId).select('order_id').executeTakeFirst()
  return stop?.order_id == null ? null : Number(stop.order_id)
}

export async function publishTrackingChangeForStop(stopId: number | null | undefined): Promise<void> {
  await publishTrackingChange(await orderOfStop(stopId))
}

/**
 * Tell the pages following an order where its courier is now.
 *
 * For a fix that moved the courier and nothing else; a stop that changed
 * state (arrived, nearby) is an `order:changed`. The position is read after
 * the write commits and under the tracking snapshot's own privacy rule.
 */
export async function publishCourierPositionForStop(stopId: number | null | undefined): Promise<void> {
  const orderId = await orderOfStop(stopId)
  if (!orderId)
    return
  if (getServer()) {
    const position = await trackingPosition(orderId)
    if (position)
      emit(trackingChannel(orderId), orderPosition, position)
  }
  await queueActivityPush(orderId)
}
