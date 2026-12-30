import { executeSql, sql } from '@stacksjs/database/runtime'

export function menuSectionsFor(businessId: number) {
  return executeSql<{ id: number, name: string, display_order: number }>(sql`
    SELECT id, name, display_order FROM categories
    WHERE (is_active IS NULL OR is_active = 1)
      AND (business_id = ${businessId} OR (business_id IS NULL AND EXISTS (
        SELECT 1 FROM products WHERE products.category_id = categories.id AND products.business_id = ${businessId}
      )))
    ORDER BY display_order, name, id
  `)
}
