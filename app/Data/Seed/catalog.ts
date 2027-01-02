import { db } from '@stacksjs/database'
import { ALL_BUSINESSES } from '../../../database/data/businesses'
import { MENUS } from '../../../database/data/menus'
import { resolveRegion } from '../../Actions/Business/regions'

/**
 * The markets.
 *
 * A market is a country's worth of rules: its currency, whether tax is quoted
 * inside the price or added at the till, and - the one a visitor notices - its
 * clock. Los Angeles and Nordrhein-Westfalen are both live, because both have
 * listings; Berlin and Amsterdam are still here and still inactive, proving
 * the schema and nothing else.
 *
 * Two active markets is the point at which "the market" stopped being a
 * singular thing anybody could ask for. Everything downstream now asks which
 * one, per business.
 */
export async function seedMarkets(): Promise<Record<string, number>> {
  const markets = [
    { name: 'Los Angeles', slug: 'los-angeles', city: 'Los Angeles', country_code: 'US', currency: 'usd', tax_mode: 'exclusive', default_tax_rate: 9.5, timezone: 'America/Los_Angeles', locale: 'en', center_latitude: 34.0195, center_longitude: -118.4912, is_active: 1 },
    { name: 'Nordrhein-Westfalen', slug: 'nordrhein-westfalen', city: 'Wuppertal', country_code: 'DE', currency: 'eur', tax_mode: 'inclusive', default_tax_rate: 19, timezone: 'Europe/Berlin', locale: 'de', center_latitude: 51.2562, center_longitude: 7.1508, is_active: 1 },
    { name: 'Berlin', slug: 'berlin', city: 'Berlin', country_code: 'DE', currency: 'eur', tax_mode: 'inclusive', default_tax_rate: 19, timezone: 'Europe/Berlin', locale: 'de', center_latitude: 52.5200, center_longitude: 13.4050, is_active: 0 },
    { name: 'Amsterdam', slug: 'amsterdam', city: 'Amsterdam', country_code: 'NL', currency: 'eur', tax_mode: 'inclusive', default_tax_rate: 9, timezone: 'Europe/Amsterdam', locale: 'nl', center_latitude: 52.3676, center_longitude: 4.9041, is_active: 1 },
  ]

  const ids: Record<string, number> = {}

  for (const market of markets) {
    const existing = await db.selectFrom('markets').where('slug', '=', market.slug).select(['id']).executeTakeFirst() as { id: number } | undefined

    if (existing) {
      if (market.is_active === 1)
        await db.updateTable('markets').set({ is_active: 1 } as never).where('id', '=', existing.id).execute()
      ids[market.slug] = Number(existing.id)
      continue
    }

    await db.insertInto('markets').values({ uuid: crypto.randomUUID(), ...market } as never).executeTakeFirst()

    const row = await db.selectFrom('markets').where('slug', '=', market.slug).select(['id']).executeTakeFirst() as { id: number }
    ids[market.slug] = Number(row.id)
  }

  return ids
}

export async function seedBusinesses(marketIds: Record<string, number>): Promise<Record<string, number>> {
  const ids: Record<string, number> = {}

  for (const seed of ALL_BUSINESSES) {
    const existing = await db.selectFrom('businesses').where('slug', '=', seed.slug).select(['id']).executeTakeFirst() as { id: number } | undefined

    if (existing) {
      ids[seed.slug] = Number(existing.id)
      continue
    }

    const partner = seed.partner === true

    /*
     * The business belongs to the market of the region it sits in, which is
     * how a restaurant in Wuppertal comes to be open at nine in the morning in
     * Wuppertal rather than at nine in the morning in California. A row with
     * no region is a Los Angeles row from before there was a second one.
     */
    const region = resolveRegion(seed.region)
    const marketId = marketIds[region.market] ?? marketIds['los-angeles'] as number

    await db.insertInto('businesses').values({
      uuid: crypto.randomUUID(),
      market_id: marketId,
      name: seed.name,
      slug: seed.slug,
      type: seed.type,
      description: seed.description,
      cuisine: seed.cuisine,
      price_tier: seed.priceTier,
      address: seed.address,
      city: seed.city,
      postal_code: seed.postalCode ?? '',
      latitude: seed.latitude,
      longitude: seed.longitude,
      phone: seed.phone ?? '',
      website: seed.website ?? '',
      hero_image: '',
      // Only invented partners can transact. A real business listed from open
      // data has agreed to nothing, so it gets discovery and nothing else.
      is_partner: partner ? 1 : 0,
      is_claimed: partner ? 1 : 0,
      offers_delivery: partner && seed.type !== 'farm' ? 1 : partner ? 1 : 0,
      offers_pickup: partner ? 1 : 0,
      offers_dine_in: partner && (seed.type === 'restaurant' || seed.type === 'cafe') ? 1 : 0,
      offers_shop: partner && seed.type === 'farm' ? 1 : 0,
      /*
       * A home kitchen drives its own deliveries, like a farm and unlike a
       * restaurant: there is one person cooking, and dispatching a courier to
       * a flat for one box of curry is not a thing that happens. The radius is
       * the walk-or-short-drive they would actually do, which is why it is a
       * fraction of a restaurant's and a fortieth of a farm's.
       */
      self_delivery: partner && (seed.type === 'farm' || seed.type === 'home_kitchen') ? 1 : 0,
      delivery_radius_meters: seed.type === 'farm' ? 40_000 : seed.type === 'home_kitchen' ? 3000 : 8000,
      minimum_order_cents: seed.type === 'farm' ? 2500 : 0,
      /*
       * Cooked to order in one pan, so the wait is a real wait rather than the
       * time it takes to plate something already on the pass.
       */
      prep_time_minutes: seed.type === 'cafe' ? 8 : seed.type === 'farm' ? 0 : seed.type === 'home_kitchen' ? 45 : 25,
      rating_average: 0,
      rating_count: 0,
      source: partner ? 'partner' : seed.source ?? 'curated',
      source_id: seed.sourceId ?? '',
      source_name: seed.source === 'osm' && seed.sourceId ? seed.sourceName ?? seed.name : '',
    } as never).executeTakeFirst()

    const row = await db.selectFrom('businesses').where('slug', '=', seed.slug).select(['id']).executeTakeFirst() as { id: number }
    ids[seed.slug] = Number(row.id)

    for (const h of seed.hours ?? []) {
      await db.insertInto('business_hours').values({
        uuid: crypto.randomUUID(),
        business_id: row.id,
        day_of_week: h.day,
        opens_at: h.open,
        closes_at: h.close,
        is_closed: 0,
      } as never).executeTakeFirst()
    }
  }

  return ids
}

/**
 * Menus, as products scoped to a business, with their modifier groups.
 *
 * Categories carry the sections, so a menu renders in the order the kitchen
 * sends it rather than alphabetically.
 */
export async function seedMenus(businessIds: Record<string, number>): Promise<number> {
  let items = 0

  for (const [slug, sections] of Object.entries(MENUS)) {
    const businessId = businessIds[slug]
    if (!businessId)
      continue

    let sectionPosition = 0

    for (const section of sections) {
      sectionPosition += 1
      const categorySlug = `${slug}-${section.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`

      let category = await db.selectFrom('categories').where('slug', '=', categorySlug).select(['id']).executeTakeFirst() as { id: number } | undefined

      if (!category) {
        await db.insertInto('categories').values({
          uuid: crypto.randomUUID(),
          name: section.name,
          slug: categorySlug,
          description: '',
          image_url: '',
          is_active: 1,
          display_order: sectionPosition,
        } as never).executeTakeFirst()

        category = await db.selectFrom('categories').where('slug', '=', categorySlug).select(['id']).executeTakeFirst() as { id: number }
      }

      for (const item of section.items) {
        const existing = await db.selectFrom('products').where('name', '=', item.name).where('business_id', '=', businessId).select(['id']).executeTakeFirst() as { id: number } | undefined
        if (existing)
          continue

        await db.insertInto('products').values({
          uuid: crypto.randomUUID(),
          business_id: businessId,
          category_id: category.id,
          name: item.name,
          description: item.description,
          price: item.priceCents,
          image_url: '',
          is_available: 1,
          inventory_count: 0,
          preparation_time: item.prepMinutes ?? 0,
          allergens: JSON.stringify(item.allergens ?? []),
          dietary_tags: JSON.stringify(item.dietaryTags ?? []),
          nutritional_info: '{}',
        } as never).executeTakeFirst()

        const product = await db.selectFrom('products').where('name', '=', item.name).where('business_id', '=', businessId).select(['id']).executeTakeFirst() as { id: number }
        items += 1

        let groupPosition = 0
        for (const group of item.modifierGroups ?? []) {
          groupPosition += 1

          await db.insertInto('modifier_groups').values({
            uuid: crypto.randomUUID(),
            product_id: product.id,
            name: group.name,
            description: group.description ?? '',
            min_selections: group.min,
            max_selections: group.max,
            allows_quantity: 0,
            position: groupPosition,
          } as never).executeTakeFirst()

          const groupRow = await db.selectFrom('modifier_groups').select(['id']).orderBy('id', 'desc').executeTakeFirst() as { id: number }

          let optionPosition = 0
          for (const option of group.options) {
            optionPosition += 1
            await db.insertInto('modifiers').values({
              uuid: crypto.randomUUID(),
              modifier_group_id: groupRow.id,
              name: option.name,
              price_delta_cents: option.priceDeltaCents ?? 0,
              is_default: option.isDefault ? 1 : 0,
              is_available: 1,
              position: optionPosition,
            } as never).executeTakeFirst()
          }
        }
      }
    }
  }

  return items
}

/**
 * One promo code per place that takes orders, so the checkout's promo row has
 * something real to accept in a demo: ten percent off, named after the place.
 *
 * Codes are unique across the marketplace, so the name carries the slug. A
 * place whose code already exists keeps it, counts and all.
 */
export async function seedPromoCodes(businessIds: Record<string, number>): Promise<void> {
  const partners = await db.selectFrom('businesses').where('is_partner', '=', 1).where('id', 'in', Object.values(businessIds))
    .select(['id', 'slug']).execute() as Array<{ id: number, slug: string }>

  for (const partner of partners) {
    const code = `${partner.slug.split('-')[0]!.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12)}10`
    const taken = await db.selectFrom('coupons').where('code', '=', code).select(['id']).executeTakeFirst()
    if (taken)
      continue

    await db.insertInto('coupons').values({
      uuid: crypto.randomUUID(),
      business_id: Number(partner.id),
      code,
      description: 'Ten percent off, for the demo.',
      status: 'Active',
      is_active: 1,
      discount_type: 'percentage',
      discount_value: 10,
      usage_count: 0,
    } as never).executeTakeFirst()
  }
}

/**
 * Tables for the places that seat people.
 *
 * Each carries its own QR token. Generated rather than written into the seed
 * data because a token is a secret, and a secret committed to a repository is
 * not one.
 */
export async function seedTables(businessIds: Record<string, number>): Promise<number> {
  let count = 0

  for (const [slug, businessId] of Object.entries(businessIds)) {
    const business = await db.selectFrom('businesses').where('id', '=', businessId).select(['offers_dine_in']).executeTakeFirst() as { offers_dine_in?: number } | undefined

    if (Number(business?.offers_dine_in) !== 1)
      continue

    const existing = await db.selectFrom('tables').where('business_id', '=', businessId).select(['id']).executeTakeFirst() as { id: number } | undefined

    if (existing)
      continue

    for (let number = 1; number <= 6; number++) {
      await db.insertInto('tables').values({
        uuid: crypto.randomUUID(),
        business_id: businessId,
        label: String(number),
        qr_token: crypto.randomUUID().replace(/-/g, ''),
        seats: number <= 2 ? 2 : 4,
        is_active: 1,
      } as never).executeTakeFirst()

      count += 1
    }
  }

  return count
}
