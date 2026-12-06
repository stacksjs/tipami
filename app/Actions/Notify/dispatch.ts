import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { mail } from '@stacksjs/email'
import { apns, fcm } from '@stacksjs/push'
import { storeJob } from '@stacksjs/queue/utils'
import { translateFor } from '../Locale/translate'
import { storefrontOrigin } from '../Request/context'

/**
 * Unified notification pipeline for Tipami (push devices, transactional email
 * via Stacks Mail / CommsHQ, and realtime channel broadcasts).
 *
 * Strictly honours Tipami's demo safety promise: synthetic `.invalid` and
 * `.test` addresses never leave the server over email.
 */

export interface PushDeviceRegistration {
  userId?: number | null
  customerId?: number | null
  businessId?: number | null
  platform: 'ios' | 'android' | 'web'
  token: string
  locale?: string
}

export interface PushPayload {
  title: string
  body: string
  category: 'courier_offer' | 'kitchen_order' | 'kitchen_escalation' | 'order_milestone' | 'substitution' | 'issue_resolved' | 'waitlist_ready'
  sound?: string
  data?: Record<string, string | number | boolean>
}

export type PushTransport = (device: { platform: string, token: string, locale: string }, payload: PushPayload) => Promise<{ delivered: boolean, invalid?: boolean }>

let customPushTransport: PushTransport | null = null

export function setPushTransportForTests(transport: PushTransport | null): void {
  customPushTransport = transport
}

function isDeliverableEmail(address: string): boolean {
  const clean = address.trim().toLowerCase()
  if (!clean || !clean.includes('@'))
    return false
  if (clean.endsWith('.invalid') || clean.endsWith('.test') || clean.endsWith('.example'))
    return false
  return true
}

export async function registerPushDevice(input: PushDeviceRegistration): Promise<{ ok: boolean, reason?: string }> {
  const token = String(input.token ?? '').trim()
  if (token.length < 16 || token.length > 512)
    return { ok: false, reason: 'Invalid device push token.' }
  const platform = input.platform === 'android' || input.platform === 'web' ? input.platform : 'ios'
  const locale = String(input.locale ?? 'en').trim().toLowerCase().slice(0, 8) || 'en'

  return await db.transaction(async () => {
    const existing = await db.selectFrom('push_devices')
      .where('platform', '=', platform)
      .where('token', '=', token)
      .select(['id', 'courier_id'])
      .executeTakeFirst()

    if (existing?.courier_id != null)
      return { ok: false, reason: 'This device is already registered for courier offers.' }

    if (existing) {
      await db.updateTable('push_devices').set({
        user_id: input.userId ?? null,
        customer_id: input.customerId ?? null,
        business_id: input.businessId ?? null,
        locale,
        active: 1,
        updated_at: new Date().toISOString(),
      } as never).where('id', '=', Number(existing.id)).execute()
    }
    else {
      await db.insertInto('push_devices').values({
        uuid: crypto.randomUUID(),
        user_id: input.userId ?? null,
        customer_id: input.customerId ?? null,
        business_id: input.businessId ?? null,
        platform,
        token,
        locale,
        active: 1,
      } as never).executeTakeFirst()
    }
    return { ok: true }
  }, sqliteWriteOptions())
}

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function apnsPushConfigured(): boolean {
  return Boolean(
    process.env.APNS_KEY_ID
    && process.env.APNS_TEAM_ID
    && (process.env.APNS_KEY || process.env.APNS_KEY_PATH),
  )
}

async function deliverPushToDevices(
  devices: Array<{ id: number, platform: string, token: string, locale: string }>,
  payload: PushPayload,
): Promise<{ sent: number, deactivated: number }> {
  let sent = 0
  let deactivated = 0
  const nowSec = Math.floor(Date.now() / 1000)

  for (const device of devices) {
    try {
      if (customPushTransport) {
        const res = await customPushTransport(device, payload)
        if (res.delivered)
          sent++
        if (res.invalid) {
          await db.updateTable('push_devices').set({ active: 0 } as never).where('id', '=', device.id).execute()
          deactivated++
        }
        continue
      }

      let ttl = 300
      if (payload.category === 'courier_offer') {
        const expiresAt = Number(payload.data?.expiresAt)
        ttl = expiresAt - nowSec
        if (!Number.isSafeInteger(ttl) || ttl < 1)
          continue
      }

      const title = payload.category === 'courier_offer'
        ? translateFor('courier.offer_title', device.locale)
        : payload.title
      const body = payload.category === 'courier_offer'
        ? translateFor('native.courier.alerts_open', device.locale)
        : payload.body

      if (device.platform === 'android') {
        const fcmCfg = await fcm.resolveConfig()
        if (!fcmCfg.projectId || !fcmCfg.serviceAccount?.clientEmail || !fcmCfg.serviceAccount.privateKey)
          continue

        const result = await fcm.send({
          to: device.token,
          notification: { title, body },
          data: { ...payload.data, category: payload.category },
          priority: payload.category === 'courier_offer' || payload.category === 'kitchen_escalation' ? 'high' : 'normal',
          ttl,
        })
        if (result.success)
          sent++
        else if (/^HTTP 404:.*"errorCode"\s*:\s*"UNREGISTERED"/s.test(result.message)) {
          await db.updateTable('push_devices').set({ active: 0, updated_at: new Date().toISOString() })
            .where('id', '=', device.id).where('token', '=', device.token).execute()
          deactivated++
        }
      }
      else if (device.platform === 'ios') {
        if (!apnsPushConfigured())
          continue

        const result = await apns.send(device.token, {
          title,
          body,
          sound: 'default',
          data: { ...payload.data, category: payload.category },
          priority: payload.category === 'courier_offer' || payload.category === 'kitchen_escalation' ? 'high' : 'normal',
        })
        if (result.success) {
          sent++
        }
        else {
          const apnsResults = Array.isArray((result.data as { results?: unknown[] } | undefined)?.results)
            ? ((result.data as { results: Array<{ status: number, reason?: string }> }).results)
            : []
          if (apnsResults.some(r => apns.isUnregistered(r))) {
            await db.updateTable('push_devices').set({ active: 0, updated_at: new Date().toISOString() })
              .where('id', '=', device.id).where('token', '=', device.token).execute()
            deactivated++
          }
        }
      }
    }
    catch (err) {
      log.warn('[tipami:push] delivery failed', { category: payload.category, platform: device.platform, error: String(err) })
    }
  }

  return { sent, deactivated }
}

export async function notifyCourierOffer(courierId: number, summary: {
  offerId: number
  expiresAt: number
}): Promise<{ sent: number }> {
  if (summary.expiresAt <= Math.floor(Date.now() / 1000))
    return { sent: 0 }
  if (!customPushTransport && !await courierOfferPushConfigured())
    return { sent: 0 }
  const devices = await db.unsafe(`
    SELECT device.id, device.platform, device.token, device.locale
    FROM push_devices AS device
    JOIN couriers AS courier ON courier.id = device.courier_id AND courier.user_id = device.user_id
    WHERE courier.id = ? AND device.active = 1 AND device.platform IN ('android', 'ios')
  `, [courierId]).execute() as Array<{ id: number, platform: string, token: string, locale: string }>

  if (devices.length === 0)
    return { sent: 0 }

  const res = await deliverPushToDevices(devices, {
    title: translateFor('courier.offer_title', 'en'),
    body: translateFor('native.courier.alerts_open', 'en'),
    category: 'courier_offer',
    sound: 'offer_chime.caf',
    data: { offerId: summary.offerId, courierId, expiresAt: summary.expiresAt },
  })
  return { sent: res.sent }
}

export async function courierOfferPushConfigured(): Promise<boolean> {
  if (apnsPushConfigured())
    return true
  const config = await fcm.resolveConfig()
  return Boolean(config.projectId && config.serviceAccount?.clientEmail && config.serviceAccount.privateKey)
}

export async function queueCourierOfferPush(offerId: number): Promise<void> {
  if (!await courierOfferPushConfigured())
    return
  await storeJob('SendCourierOfferPush', { queue: 'delivery-offers', payload: { offerId }, maxTries: 1 })
}

export async function notifyKitchenOrder(businessId: number, order: {
  orderId: number
  orderType: string
  itemCount: number
  escalated?: boolean
}): Promise<{ sent: number }> {
  const devices = await db.selectFrom('push_devices')
    .where('business_id', '=', businessId)
    .where('active', '=', 1)
    .select(['id', 'platform', 'token', 'locale'])
    .execute() as Array<{ id: number, platform: string, token: string, locale: string }>

  if (devices.length === 0)
    return { sent: 0 }

  const res = await deliverPushToDevices(devices, {
    title: order.escalated ? `Action needed: Order #${order.orderId} waiting` : `New ${order.orderType} order #${order.orderId}`,
    body: order.escalated
      ? `Order #${order.orderId} has not been acknowledged yet.`
      : `${order.itemCount} item(s) ready to confirm on your kitchen board.`,
    category: order.escalated ? 'kitchen_escalation' : 'kitchen_order',
    sound: order.escalated ? 'urgent_kitchen.caf' : 'kitchen_bell.caf',
    data: { orderId: order.orderId, businessId },
  })
  return { sent: res.sent }
}

export async function notifyBuyerOrderMilestone(input: {
  orderId: number
  customerId: number | null
  trackingToken: string
  businessName: string
  stage: string
  headline: string
  detail: string
}): Promise<{ pushSent: number, emailSent: boolean }> {
  let pushSent = 0
  let emailSent = false

  if (input.customerId) {
    const devices = await db.selectFrom('push_devices')
      .where('customer_id', '=', input.customerId)
      .where('active', '=', 1)
      .select(['id', 'platform', 'token', 'locale'])
      .execute() as Array<{ id: number, platform: string, token: string, locale: string }>

    if (devices.length > 0) {
      const res = await deliverPushToDevices(devices, {
        title: input.headline,
        body: input.detail,
        category: 'order_milestone',
        data: { orderId: input.orderId, stage: input.stage, trackingToken: input.trackingToken },
      })
      pushSent = res.sent
    }

    const customer = await db.selectFrom('customers')
      .where('id', '=', input.customerId)
      .select(['email', 'name'])
      .executeTakeFirst() as { email?: string, name?: string } | undefined

    if (customer?.email && isDeliverableEmail(customer.email)) {
      try {
        const cleanToken = String(input.trackingToken ?? '').trim()
        const trackUrl = cleanToken ? `${storefrontOrigin()}/track?code=${encodeURIComponent(cleanToken)}` : ''
        const safeDetail = escapeHtml(input.detail)
        const result = await mail.send({
          to: customer.email,
          subject: `${input.businessName}: ${input.headline}`,
          text: trackUrl ? `${input.detail}\n\nTrack your order: ${trackUrl}` : input.detail,
          html: trackUrl
            ? `<p>${safeDetail}</p><p><a href="${escapeHtml(trackUrl)}">Track your order</a></p>`
            : `<p>${safeDetail}</p>`,
          idempotencyKey: `tipami-order-${input.orderId}-${input.stage}`,
        })
        emailSent = Boolean(result.success)
      }
      catch (err) {
        log.warn('[tipami:mail] milestone email failed', { orderId: input.orderId, stage: input.stage, error: String(err) })
      }
    }
  }

  return { pushSent, emailSent }
}
