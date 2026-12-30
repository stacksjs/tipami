import { executeSql, sql } from '@stacksjs/database/runtime'

export function insertKitchenMessage(orderId: number, sender: 'buyer' | 'merchant', text: string, key: string | null) {
  return executeSql(sql`
    INSERT INTO kitchen_messages (uuid, order_id, sender, body, send_key) VALUES (${crypto.randomUUID()}, ${orderId}, ${sender}, ${text}, ${key})
    ON CONFLICT (order_id, sender, send_key) DO NOTHING
  `)
}
