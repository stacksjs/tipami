import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { mail } from '@stacksjs/email'
import { apns, fcm } from '@stacksjs/push'
import { storeJob } from '@stacksjs/queue/utils'
import { teamRoleCan } from '../Account/access'
import { translateFor } from '../Locale/translate'
import { storefrontOrigin } from '../Request/context'
import { escapeHtml, isDeliverableEmail } from './email'

/**
 * Unified notification pipeline for Tipami (push devices, transactional email
 * via Stacks Mail / CommsHQ, and realtime channel broadcasts).
 *
 * Strictly honours Tipami's demo safety promise: synthetic `.invalid` and
 * `.test` addresses never leave the server over email.
 */

export interface PushDeviceRegistration {
  /**
   * A random UUID the phone made up for its own registration. Only the phone
   * and this server know it, so it proves a request comes from that phone.
   */
  deviceId?: string | null
  userId?: number | null
  /** Whose orders the phone hears about. */
  customerId?: number | null
  /** The kitchens the phone rings for. The caller has checked they may. */
  businessIds?: number[]
  platform: 'ios' | 'android' | 'web'
  token: string
  locale?: string
}

export interface PushPayload {
  title: string
  body: string
  category: 'courier_offer' | 'kitchen_order' | 'kitchen_escalation' | 'order_milestone' | 'reservation' | 'substitution' | 'issue_resolved' | 'waitlist_ready'
  data?: Record<string, string | number | boolean>
}

export type PushTransport = (device: { platform: string, token: string, locale: string }, payload: PushPayload) => Promise<{ delivered: boolean, invalid?: boolean }>

let customPushTransport: PushTransport | null = null

export function setPushTransportForTests(transport: PushTransport | null): void {
  customPushTransport = transport
}

/** Somebody is waiting on the phone to ring now: the system may not hold these back to save battery. */
const URGENT_PUSHES: ReadonlySet<PushPayload['category']> = new Set(['courier_offer', 'kitchen_order', 'kitchen_escalation'])

const MAX_PUSH_DEVICES_PER_OWNER = 10

interface PushDeviceRow { id: number, uuid: string, user_id: number | null, customer_id: number | null, courier_id: number | null, active: number, kitchens: number }

async function findDevice(where: 'uuid = ?' | 'platform = ? AND token = ?', values: string[]): Promise<PushDeviceRow | undefined> {
  const [row] = await db.unsafe(`
    SELECT id, uuid, user_id, customer_id, courier_id, active,
      (SELECT COUNT(*) FROM push_device_kitchens WHERE push_device_id = push_devices.id) AS kitchens
    FROM push_devices WHERE ${where}
  `, values).execute() as unknown as PushDeviceRow[]
  return row
}

/**
 * Whether a registration may take over the row that already holds its token.
 *
 * A token belongs to one phone, so the row is that phone's, but a token alone
 * must not let somebody else move it: whoever holds the phone's own ID, or is
 * the person the row belongs to, may. So may anyone once the row is switched
 * off, or while it belongs to a guest who has since signed in.
 */
function mayTakeOver(row: PushDeviceRow, input: PushDeviceRegistration): boolean {
  if (row.user_id !== null && Number(row.user_id) === Number(input.userId ?? -1))
    return true
  if (row.courier_id !== null)
    return false
  return Number(row.active) === 0
    || (Boolean(input.deviceId) && row.uuid === input.deviceId)
    || (row.user_id === null && Number(row.kitchens) === 0)
}

/** Sign a phone up, or bring what it is signed up for up to date: this is the whole of it, not an addition. */
export async function registerPushDevice(input: PushDeviceRegistration): Promise<{ ok: boolean, reason?: string }> {
  const token = String(input.token ?? '').trim()
  if (token.length < 16 || token.length > 512)
    return { ok: false, reason: 'Invalid device push token.' }
  const businessIds = [...new Set(input.businessIds ?? [])]
  if (input.userId == null && input.customerId == null && !businessIds.length)
    return { ok: false, reason: 'A signed-in account, customer session, or business is required to register push notifications.' }
  const platform = input.platform === 'android' || input.platform === 'web' ? input.platform : 'ios'
  const locale = String(input.locale ?? 'en').trim().toLowerCase().slice(0, 8) || 'en'
  const owner = { user_id: input.userId ?? null, customer_id: input.customerId ?? null, business_id: null }

  return await db.transaction(async () => {
    const now = new Date().toISOString()
    const holder = await findDevice('platform = ? AND token = ?', [platform, token])
    if (holder && !mayTakeOver(holder, input))
      return { ok: false, reason: 'This device is already registered to another account.' }

    const own = input.deviceId ? await findDevice('uuid = ?', [input.deviceId]) : undefined
    if (own && own.courier_id !== null && own.id !== holder?.id)
      return { ok: false, reason: 'This device is already registered for courier offers.' }

    // A courier's row keeps its own ID, which that phone turns its offers off by.
    if (holder && (holder.courier_id !== null || !own || own.id === holder.id)) {
      if (own && own.id !== holder.id)
        await retireDevice(own, now)
      await db.updateTable('push_devices').set({
        ...owner,
        ...(!input.deviceId ? {} : holder.courier_id === null ? { uuid: input.deviceId } : { alerts_uuid: input.deviceId }),
        locale, active: 1, updated_at: now,
      } as never).where('id', '=', Number(holder.id)).execute()
      await ringFor(Number(holder.id), businessIds)
      return { ok: true }
    }

    if (own) {
      // The phone's token changed, to one an older registration of its still holds.
      if (holder)
        await retireDevice(holder, now)
      await db.updateTable('push_devices').set({ ...owner, platform, token, locale, active: 1, updated_at: now } as never)
        .where('id', '=', Number(own.id)).execute()
      await ringFor(Number(own.id), businessIds)
      return { ok: true }
    }

    const added = await db.insertInto('push_devices').values({ uuid: input.deviceId || crypto.randomUUID(), ...owner, platform, token, locale, active: 1 } as never)
      .returning('id').executeTakeFirstOrThrow()
    if (businessIds.length) {
      await ringFor(Number(added.id), businessIds)
      return { ok: true }
    }
    const ownerColumn = input.userId != null ? 'user_id' : 'customer_id'
    const ownerId = input.userId ?? input.customerId!
    const ownerRows = await db.selectFrom('push_devices')
      .where(ownerColumn as never, '=', ownerId)
      .where('active', '=', 1)
      .orderBy('id', 'desc')
      .select(['id'])
      .execute() as Array<{ id: number }>
    if (ownerRows.length > MAX_PUSH_DEVICES_PER_OWNER) {
      const staleIds = ownerRows.slice(MAX_PUSH_DEVICES_PER_OWNER).map(r => Number(r.id))
      await db.updateTable('push_devices')
        .set({ active: 0, updated_at: now } as never)
        .where('id', 'in', staleIds)
        .execute()
    }
    return { ok: true }
  }, sqliteWriteOptions())
}

/** Make these the kitchens a phone rings for. A kitchen keeps its newest phones when it has more than a team would. */
async function ringFor(deviceId: number, businessIds: number[]): Promise<void> {
  await db.unsafe(`DELETE FROM push_device_kitchens WHERE push_device_id = ? AND business_id NOT IN (SELECT value FROM json_each(?))`,
    [deviceId, JSON.stringify(businessIds)]).execute()
  for (const businessId of businessIds) {
    await db.unsafe('INSERT INTO push_device_kitchens (push_device_id, business_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [deviceId, businessId]).execute()
    await db.unsafe(`
      DELETE FROM push_device_kitchens WHERE business_id = ?1 AND id NOT IN (
        SELECT kitchen.id FROM push_device_kitchens AS kitchen JOIN push_devices AS device ON device.id = kitchen.push_device_id
        WHERE kitchen.business_id = ?1 AND device.active = 1 ORDER BY kitchen.id DESC LIMIT ?2
      )
    `, [businessId, MAX_PUSH_DEVICES_PER_OWNER]).execute()
  }
}

/** Switch a registration off and let go of its token, which another row is about to hold. */
async function retireDevice(row: PushDeviceRow, now: string): Promise<void> {
  await db.updateTable('push_devices').set({ active: 0, token: `revoked:${row.uuid}`, updated_at: now } as never)
    .where('id', '=', Number(row.id)).execute()
  await ringFor(Number(row.id), [])
}

/**
 * Sign a phone out of order and kitchen alerts: the phone's own ID is enough,
 * so one signed out while offline can still finish later, after its session is
 * gone. A token needs the person it is registered to. A courier's offers on
 * the same phone go on; they are turned off where they were turned on.
 */
export async function unregisterPushDevice(input: {
  deviceId?: string | null
  token?: string
  platform?: 'ios' | 'android' | 'web'
  userId?: number | null
  customerId?: number | null
}): Promise<{ ok: boolean, reason?: string }> {
  const token = String(input.token ?? '').trim()
  const byToken = token.length >= 16 && token.length <= 512
  if (!byToken && !input.deviceId)
    return { ok: false, reason: 'Invalid device push token.' }
  if (byToken && !input.deviceId && input.userId == null && input.customerId == null)
    return { ok: false, reason: 'Sign in or provide a session to unregister push notifications.' }
  const platform = input.platform === 'android' || input.platform === 'web' ? input.platform : 'ios'

  await db.transaction(async () => {
    const rows = await db.unsafe(`
      UPDATE push_devices
      SET active = CASE WHEN courier_id IS NULL THEN 0 ELSE active END, customer_id = NULL, business_id = NULL, alerts_uuid = NULL, updated_at = ?1
      WHERE uuid = ?2 OR alerts_uuid = ?2 OR (platform = ?3 AND token = ?4 AND (user_id = ?5 OR customer_id = ?6))
      RETURNING id
    `, [new Date().toISOString(), input.deviceId ?? '', platform, byToken ? token : '', input.userId ?? -1, input.customerId ?? -1]).execute() as Array<{ id: number }>
    for (const { id } of rows)
      await ringFor(Number(id), [])
  }, sqliteWriteOptions())
  return { ok: true }
}

function apnsPushConfigured(): boolean {
  return Boolean(
    process.env.APNS_KEY_ID
    && process.env.APNS_TEAM_ID
    && (process.env.APNS_PRIVATE_KEY || process.env.APNS_KEY || process.env.APNS_KEY_PATH),
  )
}

async function deliverPushToDevices(
  devices: Array<{ id: number, platform: string, token: string, locale: string }>,
  payload: PushPayload,
): Promise<{ sent: number, deactivated: number, failed: number }> {
  let sent = 0
  let deactivated = 0
  // Devices a send was attempted to and did not reach, for a reason other than
  // the token being gone: a transport error, a refusal, a timeout. Unlike an
  // unconfigured platform or a dead token, trying again later can succeed.
  let failed = 0
  const nowSec = Math.floor(Date.now() / 1000)

  for (const device of devices) {
    try {
      if (customPushTransport) {
        const res = await customPushTransport(device, payload)
        if (res.delivered)
          sent++
        else if (!res.invalid)
          failed++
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
          priority: URGENT_PUSHES.has(payload.category) ? 'high' : 'normal',
          ttl,
        })
        if (result.success)
          sent++
        else if (/^HTTP 404:.*"errorCode"\s*:\s*"UNREGISTERED"/s.test(result.message)) {
          await db.updateTable('push_devices').set({ active: 0, updated_at: new Date().toISOString() })
            .where('id', '=', device.id).where('token', '=', device.token).execute()
          deactivated++
        }
        else {
          failed++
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
          priority: URGENT_PUSHES.has(payload.category) ? 'high' : 'normal',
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
          else {
            failed++
          }
        }
      }
    }
    catch (err) {
      failed++
      log.warn('[tipami:push] delivery failed', { category: payload.category, platform: device.platform, error: String(err) })
    }
  }

  return { sent, deactivated, failed }
}

/** The same push to devices set to different languages, each in its own. */
async function pushInEachLanguage(
  devices: Array<{ id: number, platform: string, token: string, locale: string }>,
  payload: (locale: string) => Parameters<typeof deliverPushToDevices>[1],
): Promise<{ sent: number, failed: number }> {
  const total = { sent: 0, failed: 0 }
  for (const locale of new Set(devices.map(device => device.locale))) {
    const result = await deliverPushToDevices(devices.filter(device => device.locale === locale), payload(locale || 'en'))
    total.sent += result.sent
    total.failed += result.failed
  }
  return total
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

  const res = await pushInEachLanguage(devices, locale => ({
    title: translateFor('courier.offer_title', locale),
    body: translateFor('native.courier.alerts_open', locale),
    category: 'courier_offer',
    data: { offerId: summary.offerId, courierId, expiresAt: summary.expiresAt },
  }))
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

/**
 * The phones that ring for a kitchen. Somebody who has since left the team, or
 * whose role no longer works the board, signed up while they could: their
 * phone stays quiet from the moment they may not, not from its next visit.
 */
async function kitchenDevices(businessId: number): Promise<Array<{ id: number, platform: string, token: string, locale: string }>> {
  const rows = await db.unsafe(`
    SELECT device.id, device.platform, device.token, device.locale, device.user_id, member.role
    FROM push_device_kitchens AS kitchen
    JOIN push_devices AS device ON device.id = kitchen.push_device_id
    JOIN businesses ON businesses.id = kitchen.business_id
    LEFT JOIN team_members AS member ON member.team_id = businesses.team_id AND member.user_id = device.user_id AND member.status = 'active'
    WHERE kitchen.business_id = ? AND device.active = 1
  `, [businessId]).execute() as Array<{ id: number, platform: string, token: string, locale: string, user_id: number | null, role: string | null }>
  return rows.filter(row => row.user_id === null || teamRoleCan(String(row.role ?? ''), 'business.board'))
}

export async function notifyKitchenOrder(businessId: number, order: {
  orderId: number
  orderType: string
  itemCount: number
  escalated?: boolean
}): Promise<{ sent: number, failed: number }> {
  const devices = await kitchenDevices(businessId)
  if (devices.length === 0)
    return { sent: 0, failed: 0 }

  const words = { id: order.orderId, count: order.itemCount }
  const res = await pushInEachLanguage(devices, locale => ({
    title: translateFor(order.escalated ? 'kitchen.push_waiting_title' : 'kitchen.push_new_title', locale, words),
    body: translateFor(order.escalated ? 'kitchen.push_waiting_body' : 'kitchen.push_new_body', locale, words),
    category: order.escalated ? 'kitchen_escalation' : 'kitchen_order',
    data: { orderId: order.orderId, businessId },
  }))
  return { sent: res.sent, failed: res.failed }
}

/**
 * Email whoever owns a restaurant, in their market's language, with a link to
 * its board. Each address gets one email per key, however often the send is
 * tried. `failed` counts the owners a later try could still reach.
 */
async function emailRestaurantOwners(businessId: number, message: {
  title: (locale: string) => string
  body: (locale: string) => string
  idempotencyKey: string
}): Promise<{ sent: number, failed: number }> {
  const owners = await db.unsafe(`
    SELECT DISTINCT u.email, b.name AS business_name, m.timezone FROM businesses b
    JOIN team_members tm ON tm.team_id = b.team_id AND tm.role = 'owner' AND tm.status = 'active'
    JOIN users u ON u.id = tm.user_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.id = ?
  `, [businessId]).execute() as unknown as Array<{ email: string, business_name: string, timezone: string | null }>
  let sent = 0
  let failed = 0
  for (const owner of owners.filter(row => isDeliverableEmail(row.email))) {
    // An account does not record a language, so the owner reads their market's.
    const locale = String(owner.timezone ?? '') === 'Europe/Berlin' ? 'de' : 'en'
    const link = `${storefrontOrigin()}/manage`
    const result = await mail.send({
      to: owner.email,
      subject: `${owner.business_name}: ${message.title(locale)}`,
      text: `${message.body(locale)}\n\n${link}`,
      html: `<p>${escapeHtml(message.body(locale))}</p><p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`,
      idempotencyKey: `${message.idempotencyKey}-${owner.email}`,
    }).catch((error) => {
      log.warn('[tipami:mail] owner email failed', { businessId, error: String(error) })
      return null
    })
    if (result?.success)
      sent++
    else
      failed++
  }
  return { sent, failed }
}

/** Email the owner about an order no kitchen device could be told of. Once per order, however often it is tried. */
export async function emailKitchenEscalation(businessId: number, order: { orderId: number, itemCount: number }): Promise<{ sent: number, failed: number }> {
  const words = { id: order.orderId, count: order.itemCount }
  return emailRestaurantOwners(businessId, {
    title: locale => translateFor('kitchen.push_waiting_title', locale, words),
    body: locale => translateFor('kitchen.push_waiting_body', locale, words),
    idempotencyKey: `tipami-kitchen-escalation-${order.orderId}`,
  })
}

/**
 * Tell a restaurant about a table booked or given back: its kitchen devices,
 * and by email whoever owns it, who may have no device signed up.
 */
export async function notifyRestaurantReservation(event: 'booked' | 'cancelled', booking: {
  uuid: string
  businessId: number
  businessName: string
  guestName: string
  partySize: number
  reservedDate: string
  timeLabel: string
}): Promise<{ pushSent: number, emailSent: number }> {
  const say = (locale: string, part: 'title' | 'body') => translateFor(`reservations.alert_${event}_${part}`, locale, {
    name: booking.guestName, size: booking.partySize, date: booking.reservedDate, time: booking.timeLabel,
  })

  const devices = await kitchenDevices(booking.businessId)
  let pushSent = 0
  for (const device of devices) {
    const locale = String(device.locale || 'en')
    const result = await deliverPushToDevices([device], {
      title: say(locale, 'title'),
      body: say(locale, 'body'),
      category: 'reservation',
      data: { businessId: booking.businessId },
    })
    pushSent += result.sent
  }

  const { sent: emailSent } = await emailRestaurantOwners(booking.businessId, {
    title: locale => say(locale, 'title'),
    body: locale => say(locale, 'body'),
    idempotencyKey: `tipami-reservation-${booking.uuid}-${event}`,
  })
  return { pushSent, emailSent }
}

export async function notifyBuyerOrderMilestone(input: {
  orderId: number
  customerId: number | null
  trackingToken: string
  businessName: string
  stage: string
  /** The words, or a function giving them in a device's language. Email is in English: no address has a language. */
  headline: string | ((locale: string) => string)
  detail: string | ((locale: string) => string)
}): Promise<{ pushSent: number, emailSent: boolean }> {
  const words = (part: string | ((locale: string) => string), locale: string) => typeof part === 'string' ? part : part(locale)
  const headline = words(input.headline, 'en')
  const detail = words(input.detail, 'en')
  let pushSent = 0
  let emailSent = false

  if (input.customerId) {
    const devices = await db.selectFrom('push_devices')
      .where('customer_id', '=', input.customerId)
      .where('active', '=', 1)
      .select(['id', 'platform', 'token', 'locale'])
      .execute() as Array<{ id: number, platform: string, token: string, locale: string }>

    if (devices.length > 0) {
      for (const locale of new Set(devices.map(device => device.locale))) {
        const res = await deliverPushToDevices(devices.filter(device => device.locale === locale), {
          title: words(input.headline, locale),
          body: words(input.detail, locale),
          category: 'order_milestone',
          data: { orderId: input.orderId, stage: input.stage, trackingToken: input.trackingToken },
        })
        pushSent += res.sent
      }
    }

    const customer = await db.selectFrom('customers')
      .where('id', '=', input.customerId)
      .select(['email', 'name'])
      .executeTakeFirst() as { email?: string, name?: string } | undefined

    if (customer?.email && isDeliverableEmail(customer.email)) {
      try {
        const cleanToken = String(input.trackingToken ?? '').trim()
        const trackUrl = cleanToken ? `${storefrontOrigin()}/track?code=${encodeURIComponent(cleanToken)}` : ''
        const safeDetail = escapeHtml(detail)
        const result = await mail.send({
          to: customer.email,
          subject: `${input.businessName}: ${headline}`,
          text: trackUrl ? `${detail}\n\nTrack your order: ${trackUrl}` : detail,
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

export interface OperationsAlert {
  subject: string
  text: string
  /** One alert per key: a retried send is not a second email. */
  idempotencyKey: string
}

type OperationsMailer = (message: { to: string, subject: string, text: string, html: string, idempotencyKey: string }) => Promise<{ success?: boolean }>

/**
 * Tell the operations team something needs a person: a failed backup, not a
 * customer's order. Emailed to every user holding the `admin` role, and always
 * logged as an error, so an alert nobody could be emailed is still on record.
 *
 * Throws nothing: an alert that cannot be sent must not hide the failure it
 * was about. The caller decides what failed.
 */
export async function notifyOperations(alert: OperationsAlert, send: OperationsMailer = message => mail.send(message)): Promise<{ recipients: number, sent: number }> {
  log.error(`[tipami:ops] ${alert.subject}`, { text: alert.text })

  let recipients: string[] = []
  try {
    const rows = await db.unsafe(`
      SELECT DISTINCT users.email FROM users
      JOIN user_roles ON user_roles.user_id = users.id
      JOIN roles ON roles.id = user_roles.role_id
      WHERE roles.name = 'admin'
    `).execute() as Array<{ email: string | null }>
    recipients = rows.map(row => String(row.email ?? '')).filter(isDeliverableEmail)
  }
  catch (error) {
    log.error('[tipami:ops] could not read who to alert', { error: String(error) })
  }

  let sent = 0
  for (const to of recipients) {
    try {
      const result = await send({
        to,
        subject: `[Tipami operations] ${alert.subject}`,
        text: alert.text,
        html: `<p>${escapeHtml(alert.text).replace(/\n/g, '<br>')}</p>`,
        idempotencyKey: `${alert.idempotencyKey}-${to}`,
      })
      if (result.success)
        sent++
    }
    catch (error) {
      log.error('[tipami:ops] alert email failed', { to, error: String(error) })
    }
  }
  if (!sent)
    log.error('[tipami:ops] no operator could be emailed', { subject: alert.subject, recipients: recipients.length })
  return { recipients: recipients.length, sent }
}
