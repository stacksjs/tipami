import { executeSql, sql } from '@stacksjs/database/runtime'

export interface PushDeviceRow {
  id: number
  uuid: string
  user_id: number | null
  customer_id: number | null
  courier_id: number | null
  active: number
  kitchens: number
}

export async function findDevice(match: { uuid: string } | { platform: string, token: string }) {
  const where = 'uuid' in match
    ? sql`uuid = ${match.uuid}`
    : sql`platform = ${match.platform} AND token = ${match.token}`
  const [row] = await executeSql<PushDeviceRow>(sql`
    SELECT id, uuid, user_id, customer_id, courier_id, active,
      (SELECT COUNT(*) FROM push_device_kitchens WHERE push_device_id = push_devices.id) AS kitchens
    FROM push_devices WHERE ${where}
    LIMIT 1
  `)
  return row
}

export function removeOtherKitchens(deviceId: number, businessIds: readonly number[]) {
  return executeSql(sql`
    DELETE FROM push_device_kitchens WHERE push_device_id = ${deviceId} AND business_id NOT IN (${sql.list(businessIds)})
  `)
}

export function subscribeToKitchen(deviceId: number, businessId: number) {
  return executeSql(sql`
    INSERT INTO push_device_kitchens (push_device_id, business_id) VALUES (${deviceId}, ${businessId}) ON CONFLICT DO NOTHING
  `)
}

export function pruneKitchenDevices(businessId: number, limit: number) {
  return executeSql(sql`
    DELETE FROM push_device_kitchens WHERE business_id = ${businessId} AND id NOT IN (
      SELECT kitchen.id FROM push_device_kitchens AS kitchen JOIN push_devices AS device ON device.id = kitchen.push_device_id
      WHERE kitchen.business_id = ${businessId} AND device.active = 1 ORDER BY kitchen.id DESC LIMIT ${limit}
    )
  `)
}

export function detachDeviceAlerts(input: {
  uuid: string
  platform: string
  token: string
  userId: number
  customerId: number
}, now: string) {
  const { uuid, platform, token, userId, customerId } = input
  return executeSql<{ id: number }>(sql`
    UPDATE push_devices
    SET active = CASE WHEN courier_id IS NULL THEN 0 ELSE active END, customer_id = NULL, business_id = NULL, alerts_uuid = NULL, updated_at = ${now}
    WHERE uuid = ${uuid} OR alerts_uuid = ${uuid} OR (platform = ${platform} AND token = ${token} AND (user_id = ${userId} OR customer_id = ${customerId}))
    RETURNING id
  `)
}

export function devicesForCourier(courierId: number) {
  return executeSql<{ id: number, platform: string, token: string, locale: string }>(sql`
    SELECT device.id, device.platform, device.token, device.locale
    FROM push_devices AS device
    JOIN couriers AS courier ON courier.id = device.courier_id AND courier.user_id = device.user_id
    WHERE courier.id = ${courierId} AND device.active = 1 AND device.platform IN ('android', 'ios')
  `)
}

export function devicesForKitchen(businessId: number) {
  return executeSql<{
    id: number
    platform: string
    token: string
    locale: string
    user_id: number | null
    role: string | null
  }>(sql`
    SELECT device.id, device.platform, device.token, device.locale, device.user_id, member.role
    FROM push_device_kitchens AS kitchen
    JOIN push_devices AS device ON device.id = kitchen.push_device_id
    JOIN businesses ON businesses.id = kitchen.business_id
    LEFT JOIN team_members AS member ON member.team_id = businesses.team_id AND member.user_id = device.user_id AND member.status = 'active'
    WHERE kitchen.business_id = ${businessId} AND device.active = 1
  `)
}

export function revokeActiveDevices(now: string, userId: number) {
  return executeSql(sql`
    UPDATE push_devices SET active = 0, token = 'revoked:' || uuid, updated_at = ${now} WHERE user_id = ${userId} AND active = 1
  `)
}
