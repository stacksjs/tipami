import { describe, expect, test } from 'bun:test'
import { menuAvailabilityEditor, saveMenuAvailability } from '../../app/Actions/Merchant/menu-availability'
import { archiveMenuItem, menuItemEditor, saveMenuItem } from '../../app/Actions/Merchant/menu-item'
import { optionPricesFit, readMenuOptions, saveMenuOptions } from '../../app/Actions/Merchant/menu-options'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/*
 * The three menu editors a kitchen uses: an item's details, its groups of
 * choices, and the hours it is served. The routes in front of them (who may
 * edit, what the menu then shows) are tested with the merchant routes; these
 * are the rules each editor applies to what it is given.
 */

const database = refreshDatabase()

function kitchen(slug = 'menu-kitchen', currency = 'eur') {
  const [marketId] = database.seed('markets', [factory.market({ slug: `market-${slug}`, currency, timezone: 'Europe/Berlin' })])
  const [businessId] = database.seed('businesses', [factory.business({ slug, name: 'Menu Kitchen', market_id: marketId, is_partner: 1 })])
  const [sectionId] = database.seed('categories', [{ uuid: crypto.randomUUID(), business_id: businessId, name: 'Mains', slug: `mains-${slug}`, display_order: 1 }])
  const [productId] = database.seed('products', [factory.product({ business_id: businessId, category_id: sectionId, name: 'Stew', price: 1000 })])
  return { businessId: businessId!, sectionId: sectionId!, productId: productId! }
}

const item = { name: 'Soup', description: 'Of the day', priceCents: 650, prepMinutes: 10, categoryId: null, newSection: '' }

describe('the item editor', () => {
  test('loads the item in its market\'s currency, and nothing for another kitchen\'s item', async () => {
    const { productId, sectionId } = kitchen()
    const other = kitchen('other-kitchen')

    expect(await menuItemEditor('menu-kitchen', productId)).toEqual({
      business: { name: 'Menu Kitchen', currency: 'eur' },
      sections: [{ id: sectionId, name: 'Mains' }],
      item: { id: productId, name: 'Stew', description: '', priceCents: 1000, prepMinutes: 15, categoryId: sectionId, isAvailable: true, archived: false },
    })
    expect(await menuItemEditor('menu-kitchen', other.productId)).toBeNull()
    expect(await menuItemEditor('no-such-kitchen')).toBeNull()
  })

  test('refuses a draft out of bounds before touching the menu', async () => {
    kitchen()
    const requestId = crypto.randomUUID()
    for (const wrong of [
      { name: ' ' }, { name: 'x'.repeat(101) }, { description: 'x'.repeat(501) }, { priceCents: 0 }, { priceCents: 100_001 }, { priceCents: 9.5 },
      { prepMinutes: 0 }, { prepMinutes: 241 }, { categoryId: 0 }, { newSection: 'x'.repeat(51) }, { categoryId: 1, newSection: 'Both' },
    ])
      expect(await saveMenuItem('menu-kitchen', { ...item, ...wrong }, { requestId })).toEqual({ reason: 'invalid' })
    expect(await saveMenuItem('menu-kitchen', item, { requestId: 'not-a-uuid' })).toEqual({ reason: 'invalid' })
    assertDatabaseCount('products', 1)
  })

  test('creates a new item hidden from buyers, once per request, in a section it names', async () => {
    const { businessId } = kitchen()
    const requestId = crypto.randomUUID()

    const first = await saveMenuItem('menu-kitchen', { ...item, newSection: 'soups' }, { requestId: requestId.toUpperCase() })
    const again = await saveMenuItem('menu-kitchen', { ...item, newSection: 'Soups' }, { requestId })

    expect(again).toEqual(first)
    expect('id' in first).toBe(true)
    assertDatabaseHas('products', { uuid: requestId, business_id: businessId, name: 'Soup', price: 650, is_available: 0 })
    assertDatabaseCount('categories', 2)
    expect(await saveMenuItem('menu-kitchen', { ...item, newSection: 'SOUPS' }, { requestId: crypto.randomUUID() })).toMatchObject({ id: expect.any(Number) })
    assertDatabaseCount('categories', 2)
  })

  test('will not reuse another kitchen\'s request, or file an item in another kitchen\'s section', async () => {
    kitchen()
    const other = kitchen('other-kitchen')
    const requestId = crypto.randomUUID()
    await saveMenuItem('other-kitchen', item, { requestId })

    expect(await saveMenuItem('menu-kitchen', item, { requestId })).toEqual({ reason: 'conflict' })
    expect(await saveMenuItem('menu-kitchen', { ...item, categoryId: other.sectionId }, { requestId: crypto.randomUUID() })).toEqual({ reason: 'section' })
  })

  test('cannot lower a price below what its cheapest choices take off', async () => {
    const { productId } = kitchen()
    const [groupId] = database.seed('modifier_groups', [{ uuid: crypto.randomUUID(), product_id: productId, name: 'Size', min_selections: 1, max_selections: 1 }])
    database.seed('modifiers', [{ uuid: crypto.randomUUID(), modifier_group_id: groupId, name: 'Small', price_delta_cents: -400, is_available: 1 }])

    expect(await optionPricesFit(productId, 401)).toBe(true)
    expect(await optionPricesFit(productId, 400)).toBe(false)
    expect(await saveMenuItem('menu-kitchen', { ...item, priceCents: 400 }, { id: productId })).toEqual({ reason: 'invalid_price' })
    expect(await saveMenuItem('menu-kitchen', { ...item, priceCents: 401 }, { id: productId })).toEqual({ id: productId })
  })

  test('freezes the old name on past tickets before renaming, and edits nothing once archived', async () => {
    const { productId } = kitchen()
    const [orderId] = database.seed('orders', [{ uuid: crypto.randomUUID(), status: 'DELIVERED', order_type: 'PICKUP', total_amount: 1000 }])
    database.seed('order_items', [{ order_id: orderId, product_id: productId, quantity: 1, price: 1000, product_name: null }])

    expect(await saveMenuItem('menu-kitchen', item, { id: productId })).toEqual({ id: productId })
    assertDatabaseHas('order_items', { order_id: orderId, product_name: 'Stew' })
    assertDatabaseHas('products', { id: productId, name: 'Soup' })

    expect(await archiveMenuItem('menu-kitchen', productId, 'yes')).toEqual({ reason: 'invalid' })
    expect(await archiveMenuItem('menu-kitchen', productId, true)).toEqual({ id: productId })
    assertDatabaseHas('products', { id: productId, is_available: 0 })
    expect(await saveMenuItem('menu-kitchen', item, { id: productId })).toEqual({ reason: 'archived' })
    expect(await archiveMenuItem('menu-kitchen', productId, true)).toEqual({ id: productId })
    expect(await archiveMenuItem('menu-kitchen', 99_999, false)).toEqual({ reason: 'missing' })
  })
})

describe('the options editor', () => {
  const option = (name: string, delta = 0, fields: Record<string, unknown> = {}) => ({ name, delta, available: true, selected: false, ...fields })
  const group = (fields: Record<string, unknown> = {}) => ({ name: 'Sides', description: '', min: 0, max: 2, options: [option('Fries', 200), option('Salad', 150)], ...fields })

  async function revision(productId: number): Promise<string> {
    return (await readMenuOptions('menu-kitchen', productId))!.revision
  }

  test('loads nothing for another kitchen\'s item or an archived one', async () => {
    kitchen()
    const other = kitchen('other-kitchen')
    const [archived] = database.seed('products', [factory.product({ business_id: other.businessId, archived_at: '2026-01-01 00:00:00' })])

    expect(await readMenuOptions('menu-kitchen', other.productId)).toBeNull()
    expect(await readMenuOptions('other-kitchen', archived!)).toBeNull()
    expect(await readMenuOptions('menu-kitchen', -1)).toBeNull()
  })

  test('says what is wrong with a group of choices', async () => {
    const { productId } = kitchen()
    const save = async (groups: unknown) => saveMenuOptions('menu-kitchen', productId, await revision(productId), groups)

    expect(await save([group({ min: 3, max: 3 })])).toEqual({ reason: 'choices' })
    expect(await save([group({ max: 1, options: [option('Fries', 0, { selected: true }), option('Salad', 0, { selected: true })] })])).toEqual({ reason: 'defaults' })
    expect(await save([group({ options: [option('Fries', 0, { selected: true, available: false })] })])).toEqual({ reason: 'defaults' })
    expect(await save([group({ min: 1, options: [option('Half', -1000), option('Fries')] })])).toEqual({ reason: 'price' })
    expect(await save([group(), group({ name: ' SIDES ' })])).toEqual({ reason: 'invalid' })
    expect(await save([group({ options: [option('Fries'), option('fries')] })])).toEqual({ reason: 'invalid' })
    expect(await save([group({ id: 99_999 })])).toEqual({ reason: 'invalid' })
    expect(await save([group({ max: 0 })])).toEqual({ reason: 'invalid' })
    expect(await saveMenuOptions('menu-kitchen', productId, 42, [group()])).toEqual({ reason: 'invalid' })
    assertDatabaseCount('modifier_groups', 0)
  })

  test('saves against the revision it was loaded at, and archives what a save leaves out', async () => {
    const { productId } = kitchen()
    const loaded = await revision(productId)
    const saved = await saveMenuOptions('menu-kitchen', productId, loaded, [group()])
    if (!saved.data)
      throw new Error(saved.reason)
    const [sides] = saved.data.groups
    expect(sides).toMatchObject({ name: 'Sides', options: [{ name: 'Fries', delta: 200 }, { name: 'Salad', delta: 150 }] })

    expect(await saveMenuOptions('menu-kitchen', productId, loaded, [])).toEqual({ reason: 'conflict' })

    const [fries] = sides!.options
    const kept = await saveMenuOptions('menu-kitchen', productId, saved.data.revision, [{ ...sides!, options: [{ ...fries!, name: 'Chips' }] }])
    expect(kept).toMatchObject({ data: { groups: [{ id: sides!.id, options: [{ id: fries!.id, name: 'Chips' }] }] } })
    assertDatabaseCount('modifiers', 2)
    expect(database.connection().query('SELECT COUNT(*) AS n FROM modifiers WHERE deleted_at IS NOT NULL').get()).toEqual({ n: 1 })

    const cleared = await saveMenuOptions('menu-kitchen', productId, kept.data?.revision, [])
    expect(cleared).toMatchObject({ data: { groups: [] } })
    expect(database.connection().query('SELECT COUNT(*) AS n FROM modifier_groups WHERE deleted_at IS NOT NULL').get()).toEqual({ n: 1 })
  })
})

describe('the menu hours editor', () => {
  const lunch = [{ dayOfWeek: 1, opensAt: 660, closesAt: 900 }]

  test('lists sections and items, each with the revision of its current hours', async () => {
    const { sectionId, productId } = kitchen()
    const editor = await menuAvailabilityEditor('menu-kitchen')

    expect(editor?.business).toEqual({ name: 'Menu Kitchen', timeZone: 'Europe/Berlin' })
    expect(editor?.targets.map(target => [target.scope, target.id, target.name, target.windows])).toEqual([
      ['section', sectionId, 'Mains', []],
      ['item', productId, 'Stew', []],
    ])
    expect(await menuAvailabilityEditor('no-such-kitchen')).toBeNull()
  })

  test('sets, changes and clears hours, refusing a save made against hours that have since changed', async () => {
    const { productId } = kitchen()
    const target = (await menuAvailabilityEditor('menu-kitchen'))!.targets.find(entry => entry.scope === 'item')!

    const set = await saveMenuAvailability('menu-kitchen', { ...target, windows: lunch })
    expect(set).toMatchObject({ target: { windows: lunch } })
    assertDatabaseHas('menu_availabilities', { product_id: productId, windows: JSON.stringify(lunch) })

    // The same hours again is a no-op, whatever revision it names.
    expect(await saveMenuAvailability('menu-kitchen', { ...target, windows: lunch })).toEqual(set)
    expect(await saveMenuAvailability('menu-kitchen', { ...target, windows: [] })).toMatchObject({ reason: 'conflict', target: { windows: lunch } })

    const current = 'target' in set ? set.target : target
    expect(await saveMenuAvailability('menu-kitchen', { ...current, windows: [] })).toMatchObject({ target: { windows: [] } })
    assertDatabaseCount('menu_availabilities', 0)
  })

  test('refuses hours that are not hours, and targets that are not this kitchen\'s', async () => {
    const { sectionId } = kitchen()
    const other = kitchen('other-kitchen')
    const revision = 'any'

    expect(await saveMenuAvailability('menu-kitchen', { scope: 'section', id: sectionId, revision, windows: [{ dayOfWeek: 1, opensAt: 600, closesAt: 600 }] })).toEqual({ reason: 'invalid' })
    expect(await saveMenuAvailability('menu-kitchen', { scope: 'menu', id: sectionId, revision, windows: lunch })).toEqual({ reason: 'invalid' })
    expect(await saveMenuAvailability('menu-kitchen', { scope: 'section', id: 1.5, revision, windows: lunch })).toEqual({ reason: 'invalid' })
    expect(await saveMenuAvailability('menu-kitchen', { scope: 'item', id: other.productId, revision, windows: lunch })).toEqual({ reason: 'missing' })
    expect(await saveMenuAvailability('menu-kitchen', { scope: 'section', id: other.sectionId, revision, windows: lunch })).toEqual({ reason: 'missing' })
    expect(await saveMenuAvailability('no-such-kitchen', { scope: 'section', id: sectionId, revision, windows: lunch })).toEqual({ reason: 'missing' })
  })
})
