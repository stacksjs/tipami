import { executeSql, sql } from '@stacksjs/database/runtime'

export function kitchenOwnerEmails(businessId: number) {
  return executeSql<{ email: string, business_name: string, timezone: string | null }>(sql`
    SELECT DISTINCT u.email, b.name AS business_name, m.timezone FROM businesses b
    JOIN team_members tm ON tm.team_id = b.team_id AND tm.role = 'owner' AND tm.status = 'active'
    JOIN users u ON u.id = tm.user_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.id = ${businessId}
  `)
}

export function operationsEmails() {
  return executeSql<{ email: string | null }>(sql`
    SELECT DISTINCT users.email FROM users
    JOIN user_roles ON user_roles.user_id = users.id
    JOIN roles ON roles.id = user_roles.role_id
    WHERE roles.name = 'admin'
  `)
}
