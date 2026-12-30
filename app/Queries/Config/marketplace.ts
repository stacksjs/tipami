import { executeSql, sql } from '@stacksjs/database/runtime'

export const marketplaceSettingsKey = 'marketplace_config'

export function saveMarketplaceSettings(serialized: string) {
  return executeSql(sql`
    INSERT INTO marketplace_settings (key, value_json, updated_at)
    VALUES (${marketplaceSettingsKey}, ${serialized}, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
  `)
}
