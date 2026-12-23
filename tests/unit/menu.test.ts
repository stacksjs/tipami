import { describe, expect, test } from 'bun:test'
import { cache } from '@stacksjs/cache'
import { menuFor } from '../../app/Actions/Order/menu'
import { lineTotalCents } from '../../app/Actions/Order/pricing'
import { applyModifierPreset, matchesPreset, toggledChoices } from '../../app/Shared/commerce-extensions'
import { factory, refreshDatabase } from '../support/database'

/**
 * The menu, as the ordering screen gets it.
 *
 * `menuFor` is the only thing standing between four tables and a screen
 * somebody orders from, and it was untested. Its job is mostly assembly -
 * sections in the kitchen's order, each item with the modifier groups that
 * belong to it and the constraints those groups carry - and assembly code
 * fails by attaching the right data to the wrong parent, which renders
 * perfectly and sells the wrong thing.
 *
 * The constraints matter more than they look. `min` and `max` are what the
 * ordering drawer enforces while somebody is choosing; the server checks them
 * again at placement, so a group that arrives with the wrong numbers is not a
 * security hole - it is a customer who cannot order a pizza because the size
 * they picked was silently dropped.
 */

const database = refreshDatabase()

function seedBusiness(overrides: Record<string, unknown> = {}): number {
  const [marketId] = database.seed('markets', [{
    name: 'Los Angeles',
    slug: 'los-angeles',
    city: 'Los Angeles',
    country_code: 'US',
    currency: 'usd',
    timezone: 'America/Los_Angeles',
    locale: 'en',
    center_latitude: 34.0195,
    center_longitude: -118.4912,
    is_active: 1,
  }])

  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-kitchen',
    name: 'A Kitchen',
    cuisine: 'Italian, Pasta',
    is_partner: 1,
    offers_pickup: 1,
    market_id: marketId,
    ...overrides,
  })])

  return businessId
}

function seedCategory(name: string, order: number): number {
  const [id] = database.seed('categories', [{ name, slug: name.toLowerCase(), display_order: order, is_active: 1 }])

  return id
}

describe('a business that is not there', () => {
  test('gives nothing rather than an empty menu', async () => {
    // An empty menu and a missing business are different answers, and the
    // ordering screen shows different things for them.
    expect(await menuFor('nobody')).toBe(null)
  })
})

describe('sections', () => {
  test('come back in the order the kitchen sends them', async () => {
    // `display_order`, not insertion order and not alphabetical: a menu that
    // opens on desserts is a menu somebody has to scroll back up.
    const businessId = seedBusiness()
    const starters = seedCategory('Starters', 1)
    const mains = seedCategory('Mains', 2)
    const puddings = seedCategory('Puddings', 3)

    database.seed('products', [
      factory.product({ name: 'Tiramisu', business_id: businessId, category_id: puddings }),
      factory.product({ name: 'Bread', business_id: businessId, category_id: starters }),
      factory.product({ name: 'Ragu', business_id: businessId, category_id: mains }),
    ])

    const menu = await menuFor('a-kitchen')

    expect(menu!.sections.map(section => section.name)).toEqual(['Starters', 'Mains', 'Puddings'])
  })

  test('hold only their own items', async () => {
    const businessId = seedBusiness()
    const starters = seedCategory('Starters', 1)
    const mains = seedCategory('Mains', 2)

    database.seed('products', [
      factory.product({ name: 'Bread', business_id: businessId, category_id: starters }),
      factory.product({ name: 'Ragu', business_id: businessId, category_id: mains }),
    ])

    const menu = await menuFor('a-kitchen')

    expect(menu!.sections.find(s => s.name === 'Starters')!.items.map(i => i.name)).toEqual(['Bread'])
    expect(menu!.sections.find(s => s.name === 'Mains')!.items.map(i => i.name)).toEqual(['Ragu'])
  })
})

describe('which items appear', () => {
  test('one that is not available is left off', async () => {
    // The kitchen has run out. It should not be orderable, and a row that is
    // still on the menu greyed out is a row somebody will try to press.
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)

    database.seed('products', [
      factory.product({ name: 'On', business_id: businessId, category_id: category, is_available: 1 }),
      factory.product({ name: 'Off', business_id: businessId, category_id: category, is_available: 0 }),
    ])

    const menu = await menuFor('a-kitchen')

    expect(menu!.sections.flatMap(s => s.items).map(i => i.name)).toEqual(['On'])
  })

  test('another business\'s items do not leak in', async () => {
    const mine = seedBusiness()
    const category = seedCategory('Mains', 1)
    const [theirs] = database.seed('businesses', [factory.business({ slug: 'someone-else' })])

    database.seed('products', [
      factory.product({ name: 'Mine', business_id: mine, category_id: category }),
      factory.product({ name: 'Theirs', business_id: theirs, category_id: category }),
    ])

    const menu = await menuFor('a-kitchen')

    expect(menu!.sections.flatMap(s => s.items).map(i => i.name)).toEqual(['Mine'])
  })
})

describe('modifier groups', () => {
  test('attach to the item they belong to, with their constraints', async () => {
    // Assembly code fails by hanging the right data off the wrong parent,
    // which renders perfectly and sells the wrong thing.
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)

    const [pizzaId, saladId] = database.seed('products', [
      factory.product({ name: 'Pizza', business_id: businessId, category_id: category }),
      factory.product({ name: 'Salad', business_id: businessId, category_id: category }),
    ])

    const [sizeId] = database.seed('modifier_groups', [
      { name: 'Size', description: 'How big', min_selections: 1, max_selections: 1, product_id: pizzaId, position: 1 },
    ])
    const [dressingId] = database.seed('modifier_groups', [
      { name: 'Dressing', min_selections: 0, max_selections: 2, product_id: saladId, position: 1 },
    ])

    database.seed('modifiers', [
      { name: 'Regular', price_delta_cents: 0, is_default: 1, is_available: 1, modifier_group_id: sizeId, position: 1 },
      { name: 'Large', price_delta_cents: 500, is_default: 0, is_available: 1, modifier_group_id: sizeId, position: 2 },
      { name: 'Ranch', price_delta_cents: 100, is_default: 0, is_available: 1, modifier_group_id: dressingId, position: 1 },
    ])

    const items = (await menuFor('a-kitchen'))!.sections.flatMap(section => section.items)
    const pizza = items.find(item => item.name === 'Pizza')!
    const salad = items.find(item => item.name === 'Salad')!

    expect(pizza.groups.map(group => group.name)).toEqual(['Size'])
    expect(pizza.groups[0]!.min).toBe(1)
    expect(pizza.groups[0]!.max).toBe(1)
    expect(pizza.groups[0]!.options.map(option => option.name)).toEqual(['Regular', 'Large'])

    expect(salad.groups.map(group => group.name)).toEqual(['Dressing'])
    expect(salad.groups[0]!.max).toBe(2)
    expect(salad.groups[0]!.options.map(option => option.name)).toEqual(['Ranch'])
  })

  test('carry the default and the price difference', async () => {
    // The drawer preselects the default so the common order is two taps, and
    // shows the delta so the price moves as options are ticked.
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)
    const [productId] = database.seed('products', [factory.product({ name: 'Pizza', business_id: businessId, category_id: category })])
    const [groupId] = database.seed('modifier_groups', [{ name: 'Size', min_selections: 1, max_selections: 1, product_id: productId, position: 1 }])

    database.seed('modifiers', [
      { name: 'Regular', price_delta_cents: 0, is_default: 1, is_available: 1, modifier_group_id: groupId, position: 1 },
      { name: 'Large', price_delta_cents: 500, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 2 },
    ])

    const [group] = (await menuFor('a-kitchen'))!.sections[0]!.items[0]!.groups

    expect(group!.options.find(o => o.name === 'Regular')!.isDefault).toBe(true)
    expect(group!.options.find(o => o.name === 'Large')!.priceDeltaCents).toBe(500)
  })

  test('an unavailable option is not offered', async () => {
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)
    const [productId] = database.seed('products', [factory.product({ name: 'Pizza', business_id: businessId, category_id: category })])
    const [groupId] = database.seed('modifier_groups', [{ name: 'Extras', min_selections: 0, max_selections: 2, product_id: productId, position: 1 }])

    database.seed('modifiers', [
      { name: 'Olives', price_delta_cents: 100, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 1 },
      { name: 'Anchovy', price_delta_cents: 200, is_default: 0, is_available: 0, modifier_group_id: groupId, position: 2 },
    ])

    const [group] = (await menuFor('a-kitchen'))!.sections[0]!.items[0]!.groups

    expect(group!.options.map(option => option.name)).toEqual(['Olives'])
  })

  test('an item with nothing to choose has no groups', async () => {
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)

    database.seed('products', [factory.product({ name: 'Bread', business_id: businessId, category_id: category })])

    expect((await menuFor('a-kitchen'))!.sections[0]!.items[0]!.groups).toEqual([])
  })
})

describe('dietary tags', () => {
  test('come with each dish, so a buyer\'s diet can be matched against what the merchant tagged', async () => {
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)

    database.seed('products', [
      factory.product({ name: 'Lentil curry', business_id: businessId, category_id: category, dietary_tags: '["vegan","gluten-free"]' }),
      factory.product({ name: 'Untagged', business_id: businessId, category_id: category }),
      factory.product({ name: 'Broken', business_id: businessId, category_id: category, dietary_tags: 'vegan' }),
    ])

    const items = (await menuFor('a-kitchen'))!.sections[0]!.items

    expect(items.find(item => item.name === 'Lentil curry')!.dietaryTags).toEqual(['vegan', 'gluten-free'])
    expect(items.find(item => item.name === 'Untagged')!.dietaryTags).toEqual([])
    expect(items.find(item => item.name === 'Broken')!.dietaryTags).toEqual([])
  })
})

describe('allergens', () => {
  test('are parsed out of the column', async () => {
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)

    database.seed('products', [
      factory.product({ name: 'Pasta', business_id: businessId, category_id: category, allergens: '["gluten","egg"]' }),
    ])

    expect((await menuFor('a-kitchen'))!.sections[0]!.items[0]!.allergens).toEqual(['gluten', 'egg'])
  })

  test('a malformed list costs that dish its allergens, not the whole menu', async () => {
    // The column is a plain string and a row written by hand can hold
    // anything. Throwing here would take down the menu, which is a worse
    // outcome than showing none - though neither is good, which is why the
    // parse is defensive rather than trusting.
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)

    database.seed('products', [
      factory.product({ name: 'Broken', business_id: businessId, category_id: category, allergens: 'not json at all' }),
      factory.product({ name: 'Fine', business_id: businessId, category_id: category, allergens: '["dairy"]' }),
    ])

    const items = (await menuFor('a-kitchen'))!.sections[0]!.items

    expect(items.find(item => item.name === 'Broken')!.allergens).toEqual([])
    expect(items.find(item => item.name === 'Fine')!.allergens).toEqual(['dairy'])
  })

  test('valid JSON that is not a list is also refused', () => {
    // The distinct case from the one above, and the reason the guard is not
    // just a try/catch: `"gluten"`, `42` and `{}` all parse without throwing
    // and none of them is an allergen list. Handed straight through, the
    // ordering screen calls `.map` on a string and the menu goes blank.
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)

    database.seed('products', [
      factory.product({ name: 'A String', business_id: businessId, category_id: category, allergens: '"gluten"' }),
      factory.product({ name: 'An Object', business_id: businessId, category_id: category, allergens: '{"gluten":true}' }),
      factory.product({ name: 'A Number', business_id: businessId, category_id: category, allergens: '42' }),
    ])

    return menuFor('a-kitchen').then((menu) => {
      for (const item of menu!.sections[0]!.items)
        expect(item.allergens).toEqual([])
    })
  })
})

describe('what the business itself carries', () => {
  test('the currency comes from its market', async () => {
    // Prices are rendered against this. A euro menu priced in dollars is not a
    // formatting bug to the person paying.
    const [marketId] = database.seed('markets', [{
      name: 'Wuppertal',
      slug: 'wuppertal',
      city: 'Wuppertal',
      country_code: 'DE',
      currency: 'eur',
      timezone: 'Europe/Berlin',
      locale: 'de',
      center_latitude: 51.2562,
      center_longitude: 7.1508,
      is_active: 1,
    }])

    database.seed('businesses', [factory.business({ slug: 'german-place', market_id: marketId })])

    expect((await menuFor('german-place'))!.business.currency).toBe('eur')
  })

  test('the fulfilment flags come through as booleans', async () => {
    database.seed('businesses', [factory.business({
      slug: 'pickup-only',
      offers_pickup: 1,
      offers_delivery: 0,
      offers_dine_in: 0,
    })])

    const { business } = (await menuFor('pickup-only'))!

    expect(business.offersPickup).toBe(true)
    expect(business.offersDelivery).toBe(false)
    expect(business.offersDineIn).toBe(false)
  })
})

describe('the most popular ways to order a dish', () => {
  /** Pizza with Size (Regular, Large) and Toppings (Olives, Basil, Chili), the last of which is off the menu. */
  function seedPizza() {
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)
    const [pizzaId] = database.seed('products', [factory.product({ name: 'Pizza', business_id: businessId, category_id: category })])
    const [sizeId, toppingId] = database.seed('modifier_groups', [
      { name: 'Size', min_selections: 1, max_selections: 1, product_id: pizzaId, position: 1 },
      { name: 'Toppings', min_selections: 0, max_selections: 3, product_id: pizzaId, position: 2 },
    ])
    const [regular, large, olives, basil, chili] = database.seed('modifiers', [
      { name: 'Regular', price_delta_cents: 0, is_default: 1, is_available: 1, modifier_group_id: sizeId, position: 1 },
      { name: 'Large', price_delta_cents: 500, is_default: 0, is_available: 1, modifier_group_id: sizeId, position: 2 },
      { name: 'Olives', price_delta_cents: 100, is_default: 0, is_available: 1, modifier_group_id: toppingId, position: 1 },
      { name: 'Basil', price_delta_cents: 100, is_default: 0, is_available: 1, modifier_group_id: toppingId, position: 2 },
      { name: 'Chili', price_delta_cents: 100, is_default: 0, is_available: 0, modifier_group_id: toppingId, position: 3 },
    ])
    return { businessId, pizzaId: pizzaId!, regular: regular!, large: large!, olives: olives!, basil: basil!, chili: chili! }
  }

  /** One order line of the pizza, by a buyer, with its modifiers written in the order given. */
  function orderLine(businessId: number, pizzaId: number, customerId: number | null, modifierIds: number[], status = 'DELIVERED') {
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status, order_type: 'PICKUP', currency: 'usd',
      subtotal_cents: 1000, total_amount: 1000,
    }])
    const [itemId] = database.seed('order_items', [{ order_id: orderId, product_id: pizzaId, quantity: 1, price: 1000 }])
    database.seed('order_item_modifiers', modifierIds.map(id => ({ order_item_id: itemId, modifier_id: id, group_name: 'g', name: 'm', price_delta_cents: 0, quantity: 1 })))
  }

  test('ranks the modifier sets people actually ordered, counted once per buyer, with no invented history', async () => {
    const pizza = seedPizza()
    // No orders, no presets: nothing is made up to fill the row.
    expect((await menuFor('a-kitchen', new Date(), 'en'))!.sections[0]!.items[0]!.popularPresets).toEqual([])
    await cache.flush()
    const customers = database.seed('customers', Array.from({ length: 4 }, (_, index) => ({ uuid: crypto.randomUUID(), name: `Buyer ${index}`, email: `buyer${index}@tipami.test`, phone: '', avatar: '' })))

    // Large with olives, by three buyers, written in either order, one of
    // them twice: three people, not four lines and not two modifier rows.
    orderLine(pizza.businessId, pizza.pizzaId, customers[0]!, [pizza.large, pizza.olives])
    orderLine(pizza.businessId, pizza.pizzaId, customers[0]!, [pizza.olives, pizza.large])
    orderLine(pizza.businessId, pizza.pizzaId, customers[1]!, [pizza.olives, pizza.large])
    orderLine(pizza.businessId, pizza.pizzaId, customers[2]!, [pizza.large, pizza.olives])
    // Regular with basil, by two buyers.
    orderLine(pizza.businessId, pizza.pizzaId, customers[0]!, [pizza.regular, pizza.basil])
    orderLine(pizza.businessId, pizza.pizzaId, customers[3]!, [pizza.regular, pizza.basil])
    // One buyer's own taste is not "popular", a cancelled order was never
    // eaten, and a set with a topping that is off the menu cannot be ordered.
    orderLine(pizza.businessId, pizza.pizzaId, customers[1]!, [pizza.regular])
    orderLine(pizza.businessId, pizza.pizzaId, customers[2]!, [pizza.regular], 'CANCELLED')
    orderLine(pizza.businessId, pizza.pizzaId, customers[1]!, [pizza.large, pizza.chili])
    orderLine(pizza.businessId, pizza.pizzaId, customers[2]!, [pizza.large, pizza.chili])

    const presets = (await menuFor('a-kitchen', new Date(), 'de'))!.sections[0]!.items[0]!.popularPresets
    expect(presets.map(preset => ({ rank: preset.rank, count: preset.orderCount, label: preset.countLabel, summary: preset.summary }))).toEqual([
      { rank: 1, count: 3, label: '3 Personen', summary: 'Large, Olives' },
      { rank: 2, count: 2, label: '2 Personen', summary: 'Regular, Basil' },
    ])
  })

  test('reuses a dish\'s counted combinations for a few minutes instead of counting on every render', async () => {
    const pizza = seedPizza()
    const customers = database.seed('customers', Array.from({ length: 2 }, (_, index) => ({ uuid: crypto.randomUUID(), name: `Buyer ${index}`, email: `buyer${index}@tipami.test`, phone: '', avatar: '' })))
    orderLine(pizza.businessId, pizza.pizzaId, customers[0]!, [pizza.large])
    orderLine(pizza.businessId, pizza.pizzaId, customers[1]!, [pizza.large])
    expect((await menuFor('a-kitchen', new Date(), 'en'))!.sections[0]!.items[0]!.popularPresets.map(preset => preset.countLabel)).toEqual(['2 people'])

    orderLine(pizza.businessId, pizza.pizzaId, null, [pizza.large])
    expect((await menuFor('a-kitchen', new Date(), 'en'))!.sections[0]!.items[0]!.popularPresets.map(preset => preset.orderCount)).toEqual([2])
  })

  test('keeps extra portions distinct per buyer, discards invalid history lines, and drops presets when the kitchen lowers its cap (#397)', async () => {
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)
    const [pizzaId] = database.seed('products', [factory.product({ name: 'Pizza', price: 1000, business_id: businessId, category_id: category })])
    const [sizeId, toppingId, garnishId] = database.seed('modifier_groups', [
      { name: 'Size', min_selections: 1, max_selections: 1, allows_quantity: 0, product_id: pizzaId, position: 1 },
      { name: 'Toppings', min_selections: 0, max_selections: 3, allows_quantity: 1, product_id: pizzaId, position: 2 },
      { name: 'Garnish', min_selections: 0, max_selections: 1, allows_quantity: 0, product_id: pizzaId, position: 3 },
    ])
    const [regular, large, olives, oregano] = database.seed('modifiers', [
      { name: 'Regular', price_delta_cents: 0, is_default: 1, is_available: 1, modifier_group_id: sizeId, position: 1 },
      { name: 'Large', price_delta_cents: 500, is_default: 0, is_available: 1, modifier_group_id: sizeId, position: 2 },
      { name: 'Olives', price_delta_cents: 150, is_default: 0, is_available: 1, modifier_group_id: toppingId, position: 1 },
      { name: 'Oregano', price_delta_cents: 50, is_default: 1, is_available: 1, modifier_group_id: garnishId, position: 1 },
    ])

    const seedLine = (customerId: number, rows: Array<{ modifierId: number | null, quantity: number }>) => {
      const [orderId] = database.seed('orders', [{
        uuid: crypto.randomUUID(),
        business_id: businessId,
        customer_id: customerId,
        status: 'DELIVERED',
        order_type: 'PICKUP',
        currency: 'usd',
        subtotal_cents: 1000,
        total_amount: 1000,
      }])
      const [itemId] = database.seed('order_items', [{ order_id: orderId, product_id: pizzaId, quantity: 1, price: 1000 }])
      database.seed('order_item_modifiers', rows.map(row => ({
        order_item_id: itemId,
        modifier_id: row.modifierId,
        group_name: 'g',
        name: 'm',
        price_delta_cents: 0,
        quantity: row.quantity,
      })))
    }

    const buyers = database.seed('customers', Array.from({ length: 5 }, (_, index) => ({
      uuid: crypto.randomUUID(),
      name: `Diner ${index}`,
      email: `diner-${index}@tipami.test`,
      phone: '',
      avatar: '',
    })))

    // Three buyers ordered Regular + 1x Olives; two buyers ordered Regular + 2x Olives (one ordered it twice).
    seedLine(buyers[0]!, [{ modifierId: regular!, quantity: 1 }, { modifierId: olives!, quantity: 1 }])
    seedLine(buyers[1]!, [{ modifierId: regular!, quantity: 1 }, { modifierId: olives!, quantity: 1 }])
    seedLine(buyers[2]!, [{ modifierId: regular!, quantity: 1 }, { modifierId: olives!, quantity: 1 }])
    seedLine(buyers[3]!, [{ modifierId: regular!, quantity: 1 }, { modifierId: olives!, quantity: 2 }])
    seedLine(buyers[3]!, [{ modifierId: regular!, quantity: 1 }, { modifierId: olives!, quantity: 2 }])
    seedLine(buyers[4]!, [{ modifierId: regular!, quantity: 1 }, { modifierId: olives!, quantity: 2 }])

    // Invalid history lines (deleted option first or second, zero quantity, excessive quantity)
    // must be discarded whole so they never inflate a plain [Large] preset.
    seedLine(buyers[0]!, [{ modifierId: large!, quantity: 1 }, { modifierId: null, quantity: 1 }])
    seedLine(buyers[1]!, [{ modifierId: null, quantity: 1 }, { modifierId: large!, quantity: 1 }])
    seedLine(buyers[2]!, [{ modifierId: large!, quantity: 1 }, { modifierId: olives!, quantity: 0 }])
    seedLine(buyers[3]!, [{ modifierId: large!, quantity: 1 }, { modifierId: olives!, quantity: 51 }])

    const menu = (await menuFor('a-kitchen', new Date(), 'en'))!
    const item = menu.sections[0]!.items[0]!
    expect(item.popularPresets.map(p => ({
      count: p.orderCount,
      label: p.countLabel,
      summary: p.summary,
      toppings: p.choices[toppingId!],
      garnish: p.choices[garnishId!],
    }))).toEqual([
      { count: 3, label: '3 people', summary: 'Regular, Olives', toppings: [olives!], garnish: [] },
      { count: 2, label: '2 people', summary: 'Regular, 2× Olives', toppings: [olives!, olives!], garnish: [] },
    ])

    // Applying the double-portion preset preserves both portions, clears the optional default garnish,
    // prices 1 dish and 2 dishes with both extra portions, and clears active match once edited.
    const doublePreset = item.popularPresets[1]!
    const applied = applyModifierPreset(item, doublePreset)
    expect(applied[sizeId!]).toEqual([regular!])
    expect(applied[toppingId!]).toEqual([olives!, olives!])
    expect(applied[garnishId!]).toEqual([])
    expect(matchesPreset(applied, doublePreset)).toBe(true)

    const optionById = new Map(item.groups.flatMap(g => g.options.map(o => [o.id, o])))
    const chosenModifiers = Object.values(applied).flat().map(id => ({
      priceDeltaCents: optionById.get(id)!.priceDeltaCents,
      quantity: 1,
    }))
    expect(lineTotalCents({ unitPriceCents: item.priceCents, quantity: 1, modifiers: chosenModifiers })).toBe(1300)
    expect(lineTotalCents({ unitPriceCents: item.priceCents, quantity: 2, modifiers: chosenModifiers })).toBe(2600)

    const edited = { ...applied, [garnishId!]: toggledChoices(item.groups[2]!, applied[garnishId!]!, oregano!) ?? [] }
    expect(matchesPreset(edited, doublePreset)).toBe(false)

    // Lowering the kitchen's cap from 3 to 1 drops the double-portion preset immediately.
    database.connection().query('UPDATE modifier_groups SET max_selections = 1 WHERE id = ?').run(toppingId!)
    await cache.flush()
    const cappedItem = (await menuFor('a-kitchen', new Date(), 'en'))!.sections[0]!.items[0]!
    expect(cappedItem.popularPresets.map(p => p.summary)).toEqual(['Regular, Olives'])
  })

  test('counts two buyers who each ordered both one and two portions as two separate presets across en, de, and nl (#397)', async () => {
    const businessId = seedBusiness()
    const category = seedCategory('Mains', 1)
    const [pizzaId] = database.seed('products', [factory.product({ name: 'Pizza', price: 1000, business_id: businessId, category_id: category })])
    const [toppingId] = database.seed('modifier_groups', [
      { name: 'Toppings', min_selections: 0, max_selections: 2, allows_quantity: 1, product_id: pizzaId, position: 1 },
    ])
    const [olives] = database.seed('modifiers', [
      { name: 'Olives', price_delta_cents: 100, is_default: 0, is_available: 1, modifier_group_id: toppingId, position: 1 },
    ])
    const buyers = database.seed('customers', [
      { uuid: crypto.randomUUID(), name: 'Ada', email: 'ada@tipami.test', phone: '', avatar: '' },
      { uuid: crypto.randomUUID(), name: 'Ben', email: 'ben@tipami.test', phone: '', avatar: '' },
    ])

    for (const customerId of buyers) {
      for (const quantity of [1, 2]) {
        const [orderId] = database.seed('orders', [{
          uuid: crypto.randomUUID(),
          business_id: businessId,
          customer_id: customerId,
          status: 'DELIVERED',
          order_type: 'PICKUP',
          currency: 'eur',
          subtotal_cents: 1000,
          total_amount: 1000,
        }])
        const [itemId] = database.seed('order_items', [{ order_id: orderId, product_id: pizzaId, quantity: 1, price: 1000 }])
        database.seed('order_item_modifiers', [{
          order_item_id: itemId,
          modifier_id: olives!,
          group_name: 'Toppings',
          name: 'Olives',
          price_delta_cents: 100,
          quantity,
        }])
      }
    }

    for (const [locale, expectedLabel] of [['en', '2 people'], ['de', '2 Personen'], ['nl', '2 personen']] as const) {
      const presets = (await menuFor('a-kitchen', new Date(), locale))!.sections[0]!.items[0]!.popularPresets
      expect(presets.map(p => ({ count: p.orderCount, label: p.countLabel, summary: p.summary, choices: p.choices[toppingId!] }))).toEqual([
        { count: 2, label: expectedLabel, summary: 'Olives', choices: [olives!] },
        { count: 2, label: expectedLabel, summary: '2× Olives', choices: [olives!, olives!] },
      ])
    }
  })
})
