import { executeSql, sql } from '@stacksjs/database/runtime'

export function moveKitchens(fromId: number, toUuid: string) {
  return executeSql(sql`
    UPDATE OR IGNORE push_device_kitchens SET push_device_id = (SELECT id FROM push_devices WHERE uuid = ${toUuid}) WHERE push_device_id = ${fromId}
  `)
}

export function restoreDeviceAlerts(uuid: string, userId: number, device: {
  customer_id: number | null
  platform: string
  token: string
  locale: string | null
}, now: string) {
  return executeSql(sql`
    INSERT INTO push_devices (uuid, user_id, customer_id, platform, token, locale, active, updated_at)
    VALUES (${uuid}, ${userId}, ${device.customer_id}, ${device.platform}, ${device.token}, ${device.locale}, 1, ${now})
    ON CONFLICT (uuid) DO UPDATE SET user_id = excluded.user_id, customer_id = excluded.customer_id, platform = excluded.platform,
      token = excluded.token, locale = excluded.locale, active = 1, updated_at = excluded.updated_at
  `)
}
