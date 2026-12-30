import type { CurationRow } from '../../Actions/Admin/curation'
import { executeSql, sql } from '@stacksjs/database/runtime'
import { permissions, ROLES } from '../../Permissions'

const kitchenRoles = ROLES.filter(role => permissions.roleCan(role, 'business.board'))
export type ListingCursor = { id: number, name: string }

export async function listingBatch(limit: number, after: ListingCursor | undefined, missingKitchenAccess: boolean, onlySlugs: readonly string[] | null) {
  return await executeSql<ListingCursor & {
    slug: string
    city: string | null
    type: string
    is_partner: number
    is_claimed: number
    deleted_at: unknown
    source: string | null
    team_id: number | null
    market_id: number | null
    merge_id: number | null
    kitchen_access: CurationRow['kitchenAccess']
  }>(sql`
    WITH listings AS (
      SELECT businesses.id, businesses.slug, businesses.name, businesses.city, businesses.type,
        businesses.is_partner, businesses.is_claimed, businesses.deleted_at, businesses.source,
        businesses.team_id, businesses.market_id, listing_merges.id AS merge_id,
        CASE WHEN businesses.is_partner = 1 AND businesses.deleted_at IS NULL AND listing_merges.id IS NULL
          AND (businesses.offers_delivery = 1 OR businesses.offers_pickup = 1 OR businesses.offers_dine_in = 1)
          THEN CASE WHEN EXISTS (
            SELECT 1 FROM team_members AS member
            JOIN users ON users.id = member.user_id
            JOIN user_roles ON user_roles.user_id = users.id
            JOIN roles ON roles.id = user_roles.role_id
            WHERE member.team_id = businesses.team_id AND member.status = 'active'
              AND roles.name IN (${sql.list(kitchenRoles)})
          ) THEN 'ready' ELSE 'missing' END
        END AS kitchen_access
      FROM businesses
      LEFT JOIN listing_merges ON listing_merges.source_business_id = businesses.id
    )
    SELECT * FROM listings
    WHERE (${Number(missingKitchenAccess)} = 0 OR kitchen_access = 'missing')
      ${onlySlugs ? sql`AND slug IN (${sql.list(onlySlugs)})` : sql``}
      ${after ? sql`AND (name, id) > (${after.name}, ${after.id})` : sql``}
    ORDER BY name, id
    LIMIT ${limit}
  `)
}
