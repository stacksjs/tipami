import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'

export type OfferDevicePlatform = 'android' | 'ios'

interface OfferDevice {
  userId: number
  courierId: number
  deviceId: string
}

const deviceIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i

export function isOfferDeviceId(value: unknown): value is string {
  return typeof value === 'string' && deviceIdPattern.test(value)
}

/** The platform a courier phone registers from; an old Android build sends none. */
export function offerDevicePlatform(value: unknown): OfferDevicePlatform | null {
  if (value === undefined || value === null || value === '' || value === 'android')
    return 'android'
  return value === 'ios' ? 'ios' : null
}

const revokedToken = (deviceId: string) => `revoked:${deviceId}`

/**
 * Register (or refresh) a courier phone for offer alerts.
 *
 * A push token belongs to one installation of the app, so it can only be
 * registered once per platform. When it arrives under a new device ID (the
 * phone was signed out without reaching the server, and another courier
 * signed in), the earlier registration is the same phone's: it is revoked and
 * the token moves to the new one. Otherwise the phone would go on receiving
 * the previous courier's offers and could never register for its own.
 */
export async function registerCourierOfferDevice(device: OfferDevice, token: string, locale: string, platform: OfferDevicePlatform = 'android'): Promise<boolean> {
  return await db.transaction(async () => {
    const { userId, courierId, deviceId } = device
    const existing = await db.selectFrom('push_devices').where('uuid', '=', deviceId)
      .select(['user_id', 'courier_id', 'platform', 'active', 'token']).executeTakeFirst()
    if (existing && (existing.user_id !== userId || existing.courier_id !== courierId || existing.platform !== platform
      || existing.token === revokedToken(deviceId) || (!existing.active && existing.token === token)))
      return false

    const now = new Date().toISOString()
    const others = await db.selectFrom('push_devices').where('platform', '=', platform).where('token', '=', token)
      .where('uuid', '!=', deviceId).select(['id', 'uuid', 'user_id', 'customer_id', 'courier_id', 'alerts_uuid']).execute()
    // The same person's order and kitchen alerts on this phone move with its token.
    const kept = others.find(other => other.user_id === userId)
    const alerts = kept ? { customer_id: kept.customer_id, alerts_uuid: kept.alerts_uuid ?? (kept.courier_id === null ? kept.uuid : null) } : {}
    for (const other of others) {
      await db.updateTable('push_devices').set({ active: 0, token: revokedToken(other.uuid), updated_at: now })
        .where('uuid', '=', other.uuid).execute()
    }

    if (existing) {
      await db.updateTable('push_devices').set({ ...alerts, token, locale, active: 1, updated_at: now })
        .where('uuid', '=', deviceId).execute()
    }
    else {
      await db.insertInto('push_devices').values({
        uuid: deviceId, user_id: userId, courier_id: courierId, ...alerts, platform, token, locale, active: 1,
      }).execute()
    }
    if (kept)
      await moveKitchens(kept.id, deviceId)
    return true
  }, sqliteWriteOptions())
}

async function moveKitchens(fromId: number, toUuid: string): Promise<void> {
  await db.unsafe(`
    UPDATE OR IGNORE push_device_kitchens SET push_device_id = (SELECT id FROM push_devices WHERE uuid = ?) WHERE push_device_id = ?
  `, [toUuid, fromId]).execute()
}

/** Turn a courier's offers off. Their own orders' alerts, and their kitchens', go on under a row of their own. */
export async function revokeCourierOfferDevice({ userId, courierId, deviceId }: OfferDevice, platform: OfferDevicePlatform = 'android'): Promise<boolean> {
  return await db.transaction(async () => {
    const existing = await db.selectFrom('push_devices').where('uuid', '=', deviceId)
      .select(['id', 'user_id', 'courier_id', 'customer_id', 'alerts_uuid', 'platform', 'token', 'locale', 'active']).executeTakeFirst()

    // Keep an inactive row so a registration already in flight cannot reopen it.
    if (!existing) {
      await db.insertInto('push_devices').values({
        uuid: deviceId, user_id: userId, courier_id: courierId, platform, token: revokedToken(deviceId), active: 0,
      }).execute()
      return true
    }
    if (existing.user_id !== userId || existing.courier_id !== courierId)
      return false

    const now = new Date().toISOString()
    await db.updateTable('push_devices').set({ active: 0, token: revokedToken(deviceId), customer_id: null, alerts_uuid: null, updated_at: now })
      .where('uuid', '=', deviceId).execute()
    const kitchen = await db.selectFrom('push_device_kitchens').where('push_device_id', '=', existing.id).select('id').executeTakeFirst()
    if (existing.active && (existing.customer_id !== null || kitchen)) {
      const uuid = existing.alerts_uuid ?? crypto.randomUUID()
      await db.unsafe(`
        INSERT INTO push_devices (uuid, user_id, customer_id, platform, token, locale, active, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT (uuid) DO UPDATE SET user_id = excluded.user_id, customer_id = excluded.customer_id, platform = excluded.platform,
          token = excluded.token, locale = excluded.locale, active = 1, updated_at = excluded.updated_at
      `, [uuid, userId, existing.customer_id, existing.platform, existing.token, existing.locale, now]).execute()
      await moveKitchens(existing.id, uuid)
    }
    return true
  }, sqliteWriteOptions())
}

/**
 * Revoke a phone's offer alerts by its device ID alone.
 *
 * The ID is a random UUID the phone generated and only it and this server
 * know, so holding it proves the request comes from that phone. This is how
 * a phone that was signed out offline (its courier's session is gone) still
 * turns off the alerts it was left with. Revoking only ever removes access,
 * and a revoked ID can never register again.
 */
export async function revokeOfferDeviceById(deviceId: string): Promise<void> {
  await db.updateTable('push_devices').set({ active: 0, token: revokedToken(deviceId), updated_at: new Date().toISOString() })
    .where('uuid', '=', deviceId).where('courier_id', 'is not', null).execute()
}

/** Revoke the offer alerts of this user's phone on sign-out (`offer_device` on `/logout`). */
export async function revokeOfferDeviceForUser(userId: number, deviceId: string): Promise<void> {
  await db.updateTable('push_devices').set({ active: 0, token: revokedToken(deviceId), updated_at: new Date().toISOString() })
    .where('uuid', '=', deviceId).where('user_id', '=', userId).where('courier_id', 'is not', null).execute()
}
