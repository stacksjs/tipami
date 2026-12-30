import { describe, expect, test } from 'bun:test'
import { marketplaceOverview } from '../../app/Actions/Admin/marketplace-overview'
import { reconcileAbandonedGroupCards, unplacedGroupPayments } from '../../app/Actions/Order/group-abandonment'
import { runMarketplaceHousekeeping } from '../../app/Actions/Maintenance/housekeeping'
import {
  GROUP_LIFETIME_MS,
  GROUP_LINE_LIMIT,
  GROUP_MEMBER_LIMIT,
  groupMemberName,
  normalizeGroupCode,
  putGroupLines,
  readGroupOrder,
  removeGroupLine,
  renameGroupMember,
  setGroupStatus,
  startGroupOrder,
} from '../../app/Actions/Order/group'
import { enableGroupSplitPay, type GroupCardProvider, groupSplitSummary, markGroupSharePaid, myGroupCheckout, prepareGroupCard } from '../../app/Actions/Order/group-split'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { advanceOrder, boardFor } from '../../app/Actions/Merchant/board'
import { placementFingerprint } from '../../app/Actions/Order/placement-attempt'
import { MAX_LINE_QUANTITY } from '../../app/Actions/Order/order-limits'
import { placeOrder, placePaidGroupOrder, previewOrder } from '../../app/Actions/Order/place'
import { linkVisitorToUser } from '../../app/Actions/Visitor/identity'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * Group orders: one order that several people fill.
 *
 * What is tested here is mostly who may do what. A group is a shared thing on
 * a link anybody can be sent, so the rules that keep one member out of
 * another's lines, and the host's browser out of everybody's prices, are the
 * feature and not its error handling. The last groups are the money: a group
 * order has to come to exactly what the same lines would have cost one
 * person, and it has to be placed once.
 */

const database = refreshDatabase()

const HOST = { visitorToken: 'grouphostbrowser00000001', userId: null }
const ANA = { visitorToken: 'groupguestana00000000001', userId: null }
const BEN = { visitorToken: 'groupguestben00000000001', userId: null }
const STRANGER = { visitorToken: 'groupstranger00000000001', userId: null }

function seedMarket(overrides: Record<string, unknown> = {}): number {
  const [id] = database.seed('markets', [{
    name: 'Los Angeles',
    slug: `los-angeles-${Math.random().toString(36).slice(2, 8)}`,
    city: 'Los Angeles',
    country_code: 'US',
    currency: 'usd',
    tax_mode: 'exclusive',
    default_tax_rate: 9.5,
    timezone: 'America/Los_Angeles',
    locale: 'en',
    center_latitude: 34.0195,
    center_longitude: -118.4912,
    is_active: 1,
    ...overrides,
  }])

  return id
}

/** A partner that takes pickup orders, with a $10 dish, a $4 side, and a dish that comes in two sizes. */
function seedShop(business: Record<string, unknown> = {}) {
  const marketId = seedMarket()
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, offers_delivery: 0, offers_dine_in: 0,
    market_id: marketId, latitude: 34.0195, longitude: -118.4912, ...business,
  })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const [dish, side, sized] = database.seed('products', [
    factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'A Side', price: 400, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'A Bowl', price: 1200, business_id: businessId, category_id: categoryId }),
  ])
  const [groupId] = database.seed('modifier_groups', [{ name: 'Size', min_selections: 1, max_selections: 1, product_id: sized, position: 1 }])
  const [regular, large] = database.seed('modifiers', [
    { name: 'Regular', price_delta_cents: 0, is_default: 1, is_available: 1, modifier_group_id: groupId, position: 1 },
    { name: 'Large', price_delta_cents: 500, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 2 },
  ])

  return { businessId, marketId, categoryId: categoryId!, dish: dish!, side: side!, sized: sized!, regular: regular!, large: large! }
}

async function start(viewer = HOST, name = 'Chris'): Promise<any> {
  const started = await startGroupOrder(viewer, { businessSlug: 'a-shop', name })
  if (!started.ok)
    throw new Error(started.reason)
  return started.data
}

async function put(code: string, viewer: typeof HOST, name: string, lines: Array<Record<string, unknown>>, now?: number): Promise<any> {
  return await putGroupLines(code, viewer, { name, lines }, now)
}

function checkout(code: string, overrides: Record<string, unknown> = {}): any {
  return { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [], groupCode: code, ...HOST, ...overrides }
}

describe('what a code and a name may be', () => {
  test('a code is what a link carries, or nothing', () => {
    expect(normalizeGroupCode(' 0123456789ABCDEF0123456789abcdef ')).toBe('0123456789abcdef0123456789abcdef')
    expect(normalizeGroupCode('short')).toBe('')
    expect(normalizeGroupCode('0123456789abcdef0123456789abcde!')).toBe('')
    expect(normalizeGroupCode(42)).toBe('')
  })

  test('a name is one short line', () => {
    expect(groupMemberName('  Ana \n Maria  ')).toBe('Ana Maria')
    expect(groupMemberName('x'.repeat(90)).length).toBe(40)
    expect(groupMemberName(null)).toBe('')
  })
})

describe('starting a group', () => {
  test('gives the host a long random link, at a place that takes orders', async () => {
    seedShop()
    const group = await start()

    expect(group.code).toMatch(/^[0-9a-f]{32}$/)
    expect(group).toMatchObject({ status: 'open', hostName: 'Chris', isHost: true, myName: 'Chris', members: [], lineCount: 0, trackingToken: null })
    expect(group.business).toEqual({ slug: 'a-shop', name: 'A Shop', currency: 'usd' })
    expect(Date.parse(group.expiresAt)).toBeGreaterThan(Date.now() + GROUP_LIFETIME_MS - 60_000)
    assertDatabaseHas('group_orders', { code: group.code, status: 'open', host_name: 'Chris' })
  })

  test('needs a name, a browser or account to belong to, and somewhere that sells', async () => {
    seedShop()
    database.seed('businesses', [factory.business({ slug: 'a-listing', name: 'A Listing', is_partner: 0 })])

    expect(await startGroupOrder(HOST, { businessSlug: 'a-shop', name: '   ' })).toMatchObject({ ok: false, status: 422 })
    expect(await startGroupOrder({ visitorToken: 'no', userId: null }, { businessSlug: 'a-shop', name: 'Chris' })).toMatchObject({ ok: false, status: 401 })
    expect(await startGroupOrder(HOST, { businessSlug: 'a-listing', name: 'Chris' })).toMatchObject({ ok: false, status: 422 })
    expect(await startGroupOrder(HOST, { businessSlug: 'nowhere', name: 'Chris' })).toMatchObject({ ok: false, status: 422 })
    assertDatabaseCount('group_orders', 0)
  })

  test('is refused while the market has paused ordering', async () => {
    const { marketId } = seedShop()
    database.connection().query('UPDATE markets SET orders_paused = 1 WHERE id = ?').run(marketId)

    expect(await startGroupOrder(HOST, { businessSlug: 'a-shop', name: 'Chris' })).toMatchObject({ ok: false, status: 422 })
  })
})

describe('who reads and writes what', () => {
  test('a complete option selection survives group checkout and invalid edits leave it unchanged', async () => {
    const { dish } = seedShop()
    const [group] = database.seed('modifier_groups', [{ name: 'Extras', product_id: dish, min_selections: 0, max_selections: 50, allows_quantity: 1 }])
    const [extra] = database.seed('modifiers', [{ name: 'Sprinkles', price_delta_cents: 10, is_available: 1, modifier_group_id: group }])
    const { code } = await start()
    const modifierIds = Array(50).fill(extra)
    const saved = await put(code, HOST, 'Chris', [{ productId: dish, quantity: 1, modifierIds }])
    expect(saved.ok).toBe(true)
    expect(saved.data.subtotalCents).toBe(1500)
    expect(await putGroupLines(code, HOST, { name: 'Chris', lines: null })).toMatchObject({ ok: false, status: 422 })
    for (const invalid of [['invalid'], [true], [0], '1', Array(50).fill(1234567890)]) {
      const edit = await put(code, HOST, 'Chris', [{ productId: dish, quantity: 1, modifierIds: invalid }])
      expect(edit).toMatchObject({ ok: false, status: 422 })
    }
    const placed = await placeOrder(checkout(code))
    expect(placed).toMatchObject({ ok: true, pricing: { subtotalCents: 1500 } })
    assertDatabaseHas('order_item_modifiers', { modifier_id: extra, quantity: 50 })
  })

  test('everybody sees everybody\'s lines by name, and is told which are their own', async () => {
    const { dish, side, sized, large } = seedShop()
    const { code } = await start()

    await put(code, HOST, 'Chris', [{ productId: dish, quantity: 1 }])
    await put(code, ANA, 'Ana', [{ productId: sized, quantity: 2, modifierIds: [large], notes: 'no onions' }, { productId: side, quantity: 1 }])

    const asAna = (await readGroupOrder(code, 'a-shop', ANA) as any).data
    expect(asAna).toMatchObject({ isHost: false, myName: 'Ana', memberCount: 2, lineCount: 3, subtotalCents: 1000 + 2 * 1700 + 400 })
    expect(asAna.members.map((member: any) => [member.name, member.mine, member.host, member.subtotalCents])).toEqual([
      ['Chris', false, true, 1000],
      ['Ana', true, false, 3800],
    ])
    expect(asAna.members[1].lines[0]).toMatchObject({ name: 'A Bowl', quantity: 2, labels: ['Large'], notes: 'no onions', unitCents: 1700, lineCents: 3400 })
    // Nobody is told anybody's key, their own included.
    expect(JSON.stringify(asAna)).not.toContain('member_key')
    expect(JSON.stringify(asAna)).not.toContain(ANA.visitorToken)

    const asStranger = (await readGroupOrder(code, 'a-shop', STRANGER) as any).data
    expect(asStranger).toMatchObject({ isHost: false, myName: '' })
    expect(asStranger.members.every((member: any) => !member.mine)).toBe(true)
  })

  test('someone who signs in part way through keeps one basket, not two', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])
    const [userId] = database.seed('users', [{ uuid: crypto.randomUUID(), name: 'Ana', email: 'ana@tipami.test', password: 'unused' }])
    const signedIn = { ...ANA, userId: userId! }
    await linkVisitorToUser(userId!, ANA.visitorToken)

    await put(code, signedIn as never, 'Ana', [{ productId: side, quantity: 1 }])
    const seen = (await readGroupOrder(code, 'a-shop', signedIn) as any).data
    expect(seen).toMatchObject({ memberCount: 1, lineCount: 1, subtotalCents: 400 })
    expect(seen.members[0]).toMatchObject({ mine: true })
  })

  test('a code opened on another restaurant\'s page finds nothing', async () => {
    seedShop()
    database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1, offers_pickup: 1 })])
    const { code } = await start()

    expect(await readGroupOrder(code, 'other-shop', ANA)).toMatchObject({ ok: false, status: 404 })
    expect(await readGroupOrder('0'.repeat(32), 'a-shop', ANA)).toMatchObject({ ok: false, status: 404 })
    expect(await readGroupOrder('not a code', 'a-shop', ANA)).toMatchObject({ ok: false, status: 404 })
  })

  test('a basket replaces its owner\'s lines and nobody else\'s', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()

    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])
    await put(code, BEN, 'Ben', [{ productId: side, quantity: 3 }])
    const after = (await put(code, ANA, 'Ana', [{ productId: side, quantity: 2 }])).data

    expect(after.members.map((member: any) => [member.name, member.lines.map((line: any) => [line.name, line.quantity])])).toEqual([
      ['Ana', [['A Side', 2]]],
      ['Ben', [['A Side', 3]]],
    ])

    // An empty basket takes its owner out of the group, and only them.
    const emptied = (await put(code, ANA, 'Ana', [])).data
    expect(emptied.members.map((member: any) => member.name)).toEqual(['Ben'])
  })

  test('a dish from another menu, or no dish at all, is not written', async () => {
    const { dish, categoryId } = seedShop()
    const [otherId] = database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1 })])
    const [theirs] = database.seed('products', [factory.product({ name: 'Their Dish', price: 100, business_id: otherId, category_id: categoryId })])
    const { code } = await start()

    expect(await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }, { productId: theirs, quantity: 1 }])).toMatchObject({ ok: false, status: 422 })
    expect(await put(code, ANA, 'Ana', [{ productId: 'x' }])).toMatchObject({ ok: false, status: 422 })
    expect(await put(code, ANA, '', [{ productId: dish, quantity: 1 }])).toMatchObject({ ok: false, status: 422 })
    assertDatabaseCount('group_order_lines', 0)
  })

  test('a guest removes their own line, the host removes anybody\'s, and nobody else can', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()
    const ana = (await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }, { productId: side, quantity: 1 }])).data
    const [first, second] = ana.members[0].lines.map((line: any) => line.id)

    expect(await removeGroupLine(code, first, BEN)).toMatchObject({ ok: false, status: 403 })
    expect(await removeGroupLine(code, first, STRANGER)).toMatchObject({ ok: false, status: 403 })
    assertDatabaseCount('group_order_lines', 2)

    expect((await removeGroupLine(code, first, ANA) as any).data.lineCount).toBe(1)
    expect((await removeGroupLine(code, second, HOST) as any).data.lineCount).toBe(0)
    expect(await removeGroupLine(code, second, HOST)).toMatchObject({ ok: false, status: 404 })
  })

  test('a name change follows a member\'s own lines, and the host\'s name with them', async () => {
    const { dish } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])
    await put(code, HOST, 'Chris', [{ productId: dish, quantity: 1 }])

    const renamed = (await renameGroupMember(code, ANA, { name: 'Ana M.' }) as any).data
    expect(renamed.members.map((member: any) => member.name).sort()).toEqual(['Ana M.', 'Chris'])
    expect((await renameGroupMember(code, HOST, { name: 'Christoph' }) as any).data.hostName).toBe('Christoph')
    expect(await renameGroupMember(code, ANA, { name: ' ' })).toMatchObject({ ok: false, status: 422 })
  })

  test('only the host stops additions, opens them again, or calls it off', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])

    expect(await setGroupStatus(code, ANA, 'locked')).toMatchObject({ ok: false, status: 403 })
    expect((await setGroupStatus(code, HOST, 'locked') as any).data.status).toBe('locked')

    // Locked: a guest's basket is as it was, and the host may still tidy theirs.
    expect(await put(code, ANA, 'Ana', [{ productId: side, quantity: 5 }])).toMatchObject({ ok: false, status: 409 })
    expect(await put(code, BEN, 'Ben', [{ productId: side, quantity: 1 }])).toMatchObject({ ok: false, status: 409 })
    expect((await put(code, HOST, 'Chris', [{ productId: side, quantity: 1 }])).ok).toBe(true)
    assertDatabaseHas('group_order_lines', { member_name: 'Ana', product_id: dish, quantity: 1 })

    expect((await setGroupStatus(code, HOST, 'open') as any).data.status).toBe('open')
    expect((await put(code, BEN, 'Ben', [{ productId: side, quantity: 1 }])).ok).toBe(true)

    expect((await setGroupStatus(code, HOST, 'cancelled') as any).data.status).toBe('cancelled')
    expect(await put(code, ANA, 'Ana', [{ productId: side, quantity: 1 }])).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, HOST, 'open')).toMatchObject({ ok: false, status: 409 })
  })
})

describe('limits', () => {
  test('a group is twenty people at most, and whoever is in it can still change their own', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()

    for (let person = 0; person < GROUP_MEMBER_LIMIT; person++) {
      const answer = await put(code, { visitorToken: `groupcrowdmember${String(person).padStart(8, '0')}`, userId: null }, `Guest ${person}`, [{ productId: dish, quantity: 1 }])
      expect(answer.ok).toBe(true)
    }

    const late = await put(code, BEN, 'Ben', [{ productId: dish, quantity: 1 }])
    expect(late).toMatchObject({ ok: false, status: 409 })
    expect(late.reason).toContain(String(GROUP_MEMBER_LIMIT))

    const first = { visitorToken: 'groupcrowdmember00000000', userId: null }
    expect((await put(code, first, 'Guest 0', [{ productId: side, quantity: 2 }])).ok).toBe(true)
  })

  test('a group is sixty lines at most', async () => {
    const { dish } = seedShop()
    const { code } = await start()
    const many = (count: number) => Array.from({ length: count }, () => ({ productId: dish, quantity: 1 }))

    expect(await put(code, ANA, 'Ana', many(GROUP_LINE_LIMIT + 1))).toMatchObject({ ok: false, status: 409 })
    expect((await put(code, ANA, 'Ana', many(GROUP_LINE_LIMIT - 1))).ok).toBe(true)
    expect(await put(code, BEN, 'Ben', many(2))).toMatchObject({ ok: false, status: 409 })
    expect((await put(code, BEN, 'Ben', many(1))).data.lineCount).toBe(GROUP_LINE_LIMIT)
  })

  test('a quantity outside what a kitchen could cook is refused, never rewritten', async () => {
    const { dish } = seedShop()
    const { code } = await start()

    for (const quantity of [5000, MAX_LINE_QUANTITY + 1, -3, 1.5])
      expect(await put(code, ANA, 'Ana', [{ productId: dish, quantity }])).toMatchObject({ ok: false, status: 422 })
    const group = (await put(code, ANA, 'Ana', [{ productId: dish, quantity: MAX_LINE_QUANTITY }, { productId: dish }])).data
    expect(group.members[0].lines.map((line: any) => line.quantity)).toEqual([MAX_LINE_QUANTITY, 1])
  })

  test('one member is paced on their own, without slowing the others down', async () => {
    const { dish } = seedShop()
    const { code } = await start()
    const now = Date.now()

    let refused: any = null
    for (let change = 0; change < 80 && !refused; change++) {
      const answer = await put(code, ANA, 'Ana', [{ productId: dish, quantity: (change % 5) + 1 }], now)
      if (!answer.ok)
        refused = answer
    }

    expect(refused).toMatchObject({ ok: false, status: 429 })
    // Somebody else, the same second, from the same office.
    expect((await put(code, BEN, 'Ben', [{ productId: dish, quantity: 1 }], now)).ok).toBe(true)
    // And the first member again, a minute later.
    expect((await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }], now + 61_000)).ok).toBe(true)
  })

  test('a group nobody ordered is closed after a day', async () => {
    const { dish } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])
    const tomorrow = Date.now() + GROUP_LIFETIME_MS + 60_000

    expect((await readGroupOrder(code, 'a-shop', ANA, tomorrow) as any).data.status).toBe('expired')
    expect(await put(code, ANA, 'Ana', [{ productId: dish, quantity: 2 }], tomorrow)).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, HOST, 'locked', tomorrow)).toMatchObject({ ok: false, status: 409 })
    expect(await placeOrder(checkout(code), new Date(tomorrow))).toMatchObject({ ok: false, code: 'group_unavailable' })
  })
})

describe('checking a group out', () => {
  async function filled() {
    const shop = seedShop()
    const { code } = await start()
    await put(code, HOST, 'Chris', [{ productId: shop.dish, quantity: 1 }])
    await put(code, ANA, 'Ana', [{ productId: shop.sized, quantity: 2, modifierIds: [shop.large], notes: 'no onions' }])
    await put(code, BEN, 'Ben', [{ productId: shop.side, quantity: 3 }])
    return { ...shop, code }
  }

  test('BOGO pairs stay on one configured line for one diner, and member offers require a pass', async () => {
    const { businessId, sized, regular, large } = seedShop()
    const { code } = await start()
    const offer = (memberExclusive: boolean) => {
      const features = { itemOffers: { [sized]: { kind: 'bogo', memberExclusive } } }
      database.connection().query('UPDATE businesses SET features_json = ? WHERE id = ?').run(JSON.stringify(features), businessId)
    }
    offer(false)
    await put(code, HOST, 'Chris', [{ productId: sized, quantity: 1, modifierIds: [regular] }])
    await put(code, ANA, 'Ana', [{ productId: sized, quantity: 1, modifierIds: [large] }])
    expect(await previewOrder(checkout(code))).toMatchObject({ ok: true, pricing: { itemDealsDiscountCents: 0 } })
    await put(code, ANA, 'Ana', [{ productId: sized, quantity: 2, modifierIds: [large] }])
    expect(await previewOrder(checkout(code))).toMatchObject({ ok: true, pricing: { itemDealsDiscountCents: 1700 } })
    offer(true)
    expect(await previewOrder(checkout(code))).toMatchObject({ ok: true, pricing: { itemDealsDiscountCents: 0 } })
  })

  test('allocates inclusive VAT once and gives a dish discount to the diner who chose it', async () => {
    const { code, businessId, marketId, sized } = await filled()
    database.connection().query("UPDATE markets SET currency = 'eur', tax_mode = 'inclusive', default_tax_rate = 19 WHERE id = ?").run(marketId)
    const offers = { itemOffers: { [sized]: { kind: 'bogo' } } }
    database.connection().query('UPDATE businesses SET features_json = ? WHERE id = ?').run(JSON.stringify(offers), businessId)
    const quote = await previewOrder(checkout(code))
    if (!quote.ok)
      throw new Error(quote.reason)
    expect(quote.pricing.itemDealsDiscountCents).toBe(1700)
    expect(quote.pricing.taxCents).toBeGreaterThan(0)
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    expect(split.summary.currency).toBe('eur')
    expect(split.summary.totalCents).toBe(quote.pricing.totalCents)
    expect(split.summary.shares.map(s => [s.memberName, s.subtotalCents, s.taxShareCents]))
      .toEqual([['Chris', 1000, 0], ['Ana', 1700, 0], ['Ben', 1200, 0]])
  })

  test('an organizing host without a dish recovers only the checkout choices', async () => {
    const shop = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: shop.dish, quantity: 1, notes: 'Separate sauce' }])
    await put(code, BEN, 'Ben', [{ productId: shop.side, quantity: 1 }])
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    expect(await myGroupCheckout(code, STRANGER)).toMatchObject({ ok: false, status: 403 })
    const view = await myGroupCheckout(code, HOST)
    expect(view).toMatchObject({ ok: true, data: { share: null, receipt: null, items: [], checkout: { fulfilment: 'pickup' } } })
    expect(JSON.stringify(view)).not.toContain('Separate sauce')
    expect(await myGroupCheckout(code, ANA)).toMatchObject({ ok: true, data: { items: [{ notes: 'Separate sauce' }] } })
    expect((await setGroupStatus(code, HOST, 'cancelled')).ok).toBe(true)
    assertDatabaseCount('group_checkouts', 0)
  })

  test('only the diner can resume a reserved card payment and recover a lost confirmation', async () => {
    const { code } = await filled()
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    const share = split.summary.shares.find(s => s.memberName === 'Ana')!
    const calls: Array<string | null> = []
    let succeeded = false
    const provider: GroupCardProvider = async (request) => {
      calls.push(request.intentId)
      return {
        id: 'pi_ana', livemode: false, amount: request.amount, currency: request.currency,
        metadata: request.metadata, clientSecret: 'private_ana',
        status: succeeded ? 'succeeded' : 'requires_payment_method',
        amountReceived: succeeded ? request.amount : 0,
      }
    }
    const resume = (viewer = ANA) => prepareGroupCard(code, share.uuid, viewer, provider)
    for (const viewer of [HOST, STRANGER, BEN])
      expect(await resume(viewer)).toMatchObject({ ok: false, status: 403 })
    expect(calls).toEqual([])
    const first = await resume()
    expect(first).toMatchObject({ ok: true, state: 'ready', clientSecret: 'private_ana' })
    expect(await resume()).toEqual(first)
    expect(calls).toEqual([null, 'pi_ana'])
    expect(await setGroupStatus(code, HOST, 'open')).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, HOST, 'cancelled')).toMatchObject({ ok: false, status: 409 })
    expect(await markGroupSharePaid(code, share.uuid, 'pi_other', ANA, async () => null)).toMatchObject({ ok: false, status: 409 })
    succeeded = true
    database.connection().query("UPDATE group_orders SET created_at = '2020-01-01' WHERE code = ?").run(code)
    const [recovered, concurrent] = await Promise.all([resume(), resume()])
    expect(concurrent).toEqual(recovered)
    expect(recovered).toMatchObject({ ok: true, state: 'paid', summary: { paidCents: share.amountCents } })
    expect(JSON.stringify(recovered)).not.toContain('private_ana')
    expect(await resume()).toEqual(recovered)
    expect(calls).toEqual([null, 'pi_ana', 'pi_ana', 'pi_ana'])
  })

  test('a scheduled split expires at the preparation cutoff even when the invitation has hours left', async () => {
    const { code, businessId } = await filled()
    database.connection().query('UPDATE businesses SET prep_time_minutes = 25, busy_prep_bump_minutes = 5 WHERE id = ?').run(businessId)
    database.seed('business_hours', Array.from({ length: 7 }, (_, day) => ({
      uuid: crypto.randomUUID(), business_id: businessId, day_of_week: day, opens_at: 0, closes_at: 1440, is_closed: 0,
    })))
    const quarterHour = 15 * 60_000
    const slot = (Math.ceil(Date.now() / quarterHour) + 4) * quarterHour
    const cutoff = slot - 30 * 60_000
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup', scheduledFor: new Date(slot).toISOString() })
    expect(split.ok).toBe(true)
    expect(await myGroupCheckout(code, ANA)).toMatchObject({ data: { placeBy: new Date(cutoff).toISOString() } })
    expect(await readGroupOrder(code, 'a-shop', ANA, cutoff - 1)).toMatchObject({ data: { status: 'locked' } })
    expect(await readGroupOrder(code, 'a-shop', ANA, cutoff + 1)).toMatchObject({ data: { status: 'expired' } })
    expect((await runMarketplaceHousekeeping(new Date(cutoff - 1))).expiredGroupOrders).toBe(0)
    expect((await runMarketplaceHousekeeping(new Date(cutoff + 1))).expiredGroupOrders).toBe(1)
    expect(await myGroupCheckout(code, ANA)).toMatchObject({ data: { status: 'cancelled', share: { status: 'cancelled' } } })
  })

  test('an abandoned split cancels an uncaptured intent exactly once without refunding it', async () => {
    const { code } = await filled()
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    const share = split.summary.shares.find(s => s.memberName === 'Ana')!
    const group = database.connection().query('SELECT id FROM group_orders WHERE code = ?').get(code) as { id: number }
    const intent = {
      id: 'pi_uncaptured', status: 'requires_payment_method', livemode: false,
      amount: share.amountCents, currency: share.currency, amount_received: 0, latest_charge: null,
      metadata: { groupOrderId: String(group.id), groupShareUuid: share.uuid },
    }
    const prepared = await prepareGroupCard(code, share.uuid, ANA, async () => ({
      ...intent, amountReceived: 0, clientSecret: 'private',
    }))
    expect(prepared.state).toBe('ready')
    database.connection().query("UPDATE group_orders SET created_at = '2020-01-01' WHERE code = ?").run(code)
    expect((await runMarketplaceHousekeeping()).expiredGroupOrders).toBe(1)

    const cancelled: string[] = []
    const cards = {
      retrieve: async () => intent,
      cancel: async (id: string) => {
        cancelled.push(id)
        return { ...intent, status: 'canceled' }
      },
      list: async () => [],
      refund: async () => { throw new Error('No captured money to refund') },
    }
    expect(await reconcileAbandonedGroupCards(cards)).toEqual({ cancelled: 1, refunded: 0, unresolved: 0 })
    expect(await reconcileAbandonedGroupCards(cards)).toEqual({ cancelled: 0, refunded: 0, unresolved: 0 })
    expect(cancelled).toEqual([intent.id])
    expect(await unplacedGroupPayments()).toEqual([])
  })

  test('housekeeping closes expired splits before returning cards, even after a missed confirmation', async () => {
    const { code } = await filled()
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    const share = split.summary.shares.find(s => s.memberName === 'Ana')!
    const provider: GroupCardProvider = async request => ({
      id: 'pi_interrupted', status: 'requires_payment_method', livemode: false,
      amount: request.amount, amountReceived: 0, currency: request.currency,
      metadata: request.metadata, clientSecret: 'private',
    })
    expect(await prepareGroupCard(code, share.uuid, ANA, provider)).toMatchObject({ state: 'ready' })
    const [started] = await unplacedGroupPayments()
    expect(started).toMatchObject({ paidCents: 0, unconfirmedCents: split.summary.totalCents, pendingCardCents: share.amountCents, pendingCards: 1, state: 'waiting' })
    expect(Object.keys(started!).sort()).toEqual(['businessName', 'currency', 'groupId', 'paidCents', 'paidShares', 'pendingCardCents', 'pendingCards', 'placeBy', 'state', 'timeZone', 'totalShares', 'unconfirmedCents'])
    expect((await runMarketplaceHousekeeping()).expiredGroupOrders).toBe(0)
    database.connection().query("UPDATE group_orders SET created_at = '2020-01-01' WHERE code = ?").run(code)
    expect((await runMarketplaceHousekeeping()).expiredGroupOrders).toBe(1)
    expect((await readGroupOrder(code, 'a-shop', ANA) as any).data.status).toBe('cancelled')
    expect(await placePaidGroupOrder(code, HOST)).toMatchObject({ ok: false })
    const group = database.connection().query('SELECT id FROM group_orders WHERE code = ?').get(code) as { id: number }
    const metadata = { groupOrderId: String(group.id), groupShareUuid: share.uuid }
    const intent = {
      id: 'pi_interrupted', status: 'succeeded', livemode: false, amount: share.amountCents,
      amount_received: share.amountCents, currency: share.currency, metadata, created: 1700000000,
      latest_charge: { created: 1700000000, livemode: false, disputed: false, amount_refunded: 0, amount_captured: share.amountCents },
    }
    let refunds = 0
    const cards = {
      retrieve: async () => intent,
      cancel: async () => { throw new Error('Captured cards cannot be cancelled') },
      list: async () => [],
      refund: async () => {
        refunds++
        return { id: 're_interrupted', payment_intent: intent.id, livemode: false, status: 'succeeded', amount: intent.amount, currency: intent.currency, metadata }
      },
    }
    expect(await reconcileAbandonedGroupCards({ ...cards, retrieve: async () => ({ ...intent, metadata: {} }) })).toMatchObject({ unresolved: 1 })
    expect(refunds).toBe(0)
    expect(await unplacedGroupPayments()).toEqual([{ ...started, unconfirmedCents: share.amountCents, state: 'cancelled' }])
    expect(await reconcileAbandonedGroupCards(cards)).toEqual({ cancelled: 0, refunded: 1, unresolved: 0 })
    expect(await reconcileAbandonedGroupCards(cards)).toEqual({ cancelled: 0, refunded: 0, unresolved: 0 })
    expect(refunds).toBe(1)
    expect(await unplacedGroupPayments()).toEqual([])
    expect((await marketplaceOverview()).groups).toBe(0)
    expect(await myGroupCheckout(code, ANA)).toMatchObject({ data: { receipt: { refundedCents: share.amountCents } } })
    expect(await markGroupSharePaid(code, share.uuid, intent.id, ANA, async () => ({ ...intent, amountReceived: intent.amount }))).toMatchObject({ ok: false, status: 409 })
  })

  test('expired groups owe nothing and only verified refunds survive a worker restart', async () => {
    const { code } = await filled()
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    const share = split.summary.shares.find(s => s.memberName === 'Ana')!
    const sql = database.connection()
    const group = sql.query('SELECT id FROM group_orders WHERE code = ?').get(code) as { id: number }
    const metadata = { groupOrderId: String(group.id), groupShareUuid: share.uuid }
    const intent = {
      id: 'pi_returned', status: 'succeeded', livemode: false, amount: share.amountCents,
      amount_received: share.amountCents, currency: share.currency, metadata,
      latest_charge: { created: 1700000000, livemode: false, disputed: false, amount_refunded: share.amountCents, amount_captured: share.amountCents },
    }
    expect((await markGroupSharePaid(code, share.uuid, intent.id, ANA, async () => ({ ...intent, amountReceived: intent.amount }))).ok).toBe(true)
    expect(await unplacedGroupPayments()).toMatchObject([{ groupId: group.id, paidCents: share.amountCents, unconfirmedCents: split.summary.totalCents - share.amountCents, paidShares: 1, totalShares: 3, pendingCardCents: 0, pendingCards: 0, timeZone: 'America/Los_Angeles', state: 'waiting' }])
    sql.query("UPDATE group_checkouts SET checkout = json_set(checkout, '$.placeBy', '2020-01-01T00:00:00.000Z') WHERE group_order_id = ?").run(group.id)
    expect(await unplacedGroupPayments()).toMatchObject([{ groupId: group.id, paidCents: share.amountCents, state: 'expired' }])
    await runMarketplaceHousekeeping()
    expect(await unplacedGroupPayments()).toMatchObject([{ groupId: group.id, paidCents: share.amountCents, state: 'cancelled' }])
    const refund = { id: 're_existing', payment_intent: intent.id, amount: intent.amount, currency: intent.currency, status: 'succeeded', metadata }
    let writes = 0
    const cards = {
      retrieve: async () => intent,
      list: async () => [refund],
      cancel: async () => { writes++; return intent },
      refund: async () => { writes++; return refund },
    }
    for (const change of [{ status: 'pending' }, { amount: 1 }, { payment_intent: 'pi_other' }, { metadata: {} }]) {
      expect(await reconcileAbandonedGroupCards({ ...cards, list: async () => [{ ...refund, ...change }] })).toMatchObject({ unresolved: 1 })
      expect(await myGroupCheckout(code, ANA)).toMatchObject({ data: { receipt: { refundedCents: 0 } } })
    }
    expect(await reconcileAbandonedGroupCards(cards)).toMatchObject({ refunded: 1 })
    expect(writes).toBe(0)
    const summary = await groupSplitSummary(code)
    expect(summary).toMatchObject({ remainingCents: 0, allPaid: false, paidCents: 0 })
    expect(summary?.shares.every(s => s.status === 'refunded' || s.status === 'cancelled')).toBe(true)
  })

  test('reopening during card creation never hands out a secret for a stale share', async () => {
    const { code } = await filled()
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    const share = split.summary.shares[0]!
    const result = await prepareGroupCard(code, share.uuid, HOST, async (request) => {
      expect((await setGroupStatus(code, HOST, 'open')).ok).toBe(true)
      return {
        id: 'pi_stale', livemode: false, status: 'requires_payment_method', amountReceived: 0,
        amount: request.amount, metadata: request.metadata, currency: request.currency, clientSecret: 'private_stale',
      }
    })
    expect(result).toMatchObject({ ok: false, status: 409 })
    expect(result).not.toHaveProperty('clientSecret')
    assertDatabaseCount('group_order_shares', 0)
  })

  test('only confirmed cancellation releases the basket and retires the payment key', async () => {
    const { code } = await filled()
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    const share = split.summary.shares[0]!
    let status = 'requires_payment_method'
    const provider: GroupCardProvider = async request => ({
      id: 'pi_card', livemode: false, status, amountReceived: 0, amount: request.amount,
      metadata: request.metadata, currency: request.currency, clientSecret: 'secret',
    })
    const resume = () => prepareGroupCard(code, share.uuid, HOST, provider)
    expect(await resume()).toMatchObject({ ok: true, state: 'ready' })
    status = 'processing'
    expect(await resume()).toEqual({ ok: true, state: 'processing' })
    expect(await setGroupStatus(code, HOST, 'open')).toMatchObject({ ok: false, status: 409 })
    const result = await prepareGroupCard(code, share.uuid, HOST, async (request) => {
      expect(request.cancel).toBe(true)
      status = 'canceled'
      return provider(request)
    }, 'cancel')
    if (!result.ok || result.state !== 'canceled')
      throw new Error('Expected the canceled share to be replaced')
    expect(result.summary.shares[0]!.uuid).not.toBe(share.uuid)
    expect(result.summary.remainingCents).toBe(split.summary.totalCents)
    expect(await resume()).toMatchObject({ ok: false, status: 404 })
    expect((await setGroupStatus(code, HOST, 'open')).ok).toBe(true)
  })

  test('a delayed provider response cannot settle a reopened group', async () => {
    const { code } = await filled()
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup' })
    if (!split.ok)
      throw new Error(split.reason)
    const share = split.summary.shares[0]!
    const row = database.connection().query('SELECT id FROM group_orders WHERE code = ?').get(code) as { id: number }
    const result = await markGroupSharePaid(code, share.uuid, 'pi_delayed', HOST, async (id) => {
      expect((await setGroupStatus(code, HOST, 'open')).ok).toBe(true)
      return {
        id, livemode: false, status: 'succeeded', amount: share.amountCents, amountReceived: share.amountCents,
        currency: share.currency, metadata: { groupShareUuid: share.uuid, groupOrderId: String(row.id) },
      }
    })
    expect(result).toMatchObject({ ok: false, status: 409 })
    assertDatabaseCount('group_order_shares', 0)
  })

  test('costs exactly what the same lines cost one person', async () => {
    const { code, dish, sized, large, side } = await filled()
    const alone = await previewOrder({
      businessSlug: 'a-shop', fulfilment: 'pickup', ...HOST,
      lines: [{ productId: dish, quantity: 1 }, { productId: sized, quantity: 2, modifierIds: [large] }, { productId: side, quantity: 3 }],
    }) as any
    const together = await previewOrder(checkout(code)) as any

    expect(together.ok).toBe(true)
    expect(together.pricing).toEqual(alone.pricing)
    expect(together.pricing.subtotalCents).toBe(1000 + 2 * 1700 + 3 * 400)
  })

  test('is built from the group\'s rows, whatever the request claims the others ordered', async () => {
    const { code, dish, sized } = await filled()
    const honest = await previewOrder(checkout(code)) as any

    // A host's browser saying everybody had one cheap side, or nothing, or a
    // thousand bowls, is not asked.
    for (const lines of [[], [{ productId: dish, quantity: 1 }], [{ productId: sized, quantity: 50 }], [{ productId: 999_999, quantity: 1 }]]) {
      const quoted = await previewOrder(checkout(code, { lines })) as any
      expect(quoted.pricing).toEqual(honest.pricing)
    }
  })

  test('paid diners produce one kitchen ticket and one payment per card across simultaneous host retries', async () => {
    const { code, dish } = await filled()
    const split = await enableGroupSplitPay(code, HOST, { fulfilment: 'pickup', storeTipCents: 129 })
    if (!split.ok)
      throw new Error(split.reason)
    const { shares, totalCents } = split.summary
    expect(await unplacedGroupPayments()).toEqual([])
    expect((await marketplaceOverview()).groups).toBe(0)
    const group = database.connection().query('SELECT id FROM group_orders WHERE code = ?').get(code) as { id: number }
    const verify = async (id: string) => {
      const share = shares.find(s => id === 'pi_' + s.id)!
      return {
        id, livemode: false, status: 'succeeded', amount: share.amountCents, amountReceived: share.amountCents,
        currency: share.currency, metadata: { groupShareUuid: share.uuid, groupOrderId: String(group.id) },
      }
    }
    for (const share of shares) {
      expect((await placePaidGroupOrder(code, HOST, verify)).ok).toBe(false)
      expect((await markGroupSharePaid(code, share.uuid, 'pi_' + share.id, HOST, verify)).ok).toBe(true)
    }
    expect((await placePaidGroupOrder(code, ANA, verify)).ok).toBe(false)
    expect((await placePaidGroupOrder(code, HOST, async id => id === 'pi_' + shares[1]!.id ? null : verify(id))).ok).toBe(false)
    expect(await unplacedGroupPayments()).toMatchObject([{ groupId: group.id, paidCents: totalCents, unconfirmedCents: 0, paidShares: 3, totalShares: 3, pendingCardCents: 0, state: 'ready', pendingCards: 0 }])
    expect((await marketplaceOverview()).groups).toBe(1)
    const changePrice = database.connection().query('UPDATE products SET price = ? WHERE id = ?')
    changePrice.run(1300, dish)
    expect((await placePaidGroupOrder(code, HOST, verify)).ok).toBe(false)
    assertDatabaseCount('orders', 0)
    assertDatabaseCount('payments', 0)
    changePrice.run(1000, dish)
    const [one, two] = await Promise.all([placePaidGroupOrder(code, HOST, verify), placePaidGroupOrder(code, HOST, verify)])
    if (!one.ok || !two.ok)
      throw new Error('Both attempts must resolve to the same placed order')
    expect(await unplacedGroupPayments()).toEqual([])
    expect((await marketplaceOverview()).groups).toBe(0)
    expect(two.orderId).toBe(one.orderId)
    expect(two.trackingToken).toBe(one.trackingToken)
    expect([one.replayed, two.replayed].filter(Boolean)).toHaveLength(1)
    expect(await placePaidGroupOrder(code, HOST, async () => null)).toMatchObject({ ok: true, replayed: true, orderId: one.orderId })
    expect((await placePaidGroupOrder(code, BEN, verify)).ok).toBe(false)
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('payments', 3)
    assertDatabaseHas('group_orders', { code, status: 'ordered' })
    for (const share of shares)
      assertDatabaseHas('payments', { order_id: one.orderId, transaction_id: 'pi_' + share.id, status: 'succeeded', amount: share.amountCents })
    const board = await boardFor('a-shop')
    const tickets = board!.active.filter(order => order.id === one.orderId)
    expect(tickets).toHaveLength(1)
    expect(tickets[0]!.awaitingPayment).toBe(false)
    expect(tickets[0]!.items.map(line => [line.person, line.quantity])).toEqual([['Chris', 1], ['Ana', 2], ['Ben', 3]])
    const ledger = database.connection().query('SELECT SUM(amount_cents) AS total FROM ledger_entries WHERE order_id = ?').get(one.orderId)
    expect(ledger).toEqual({ total: totalCents })

    expect((await advanceOrder(one.orderId, 'CANCELLED')).ok).toBe(true)
    const cancellation = database.connection().query('SELECT id FROM delivery_cancellations WHERE order_id = ?').get(one.orderId) as { id: number }
    const refunds = new Map<string, number>()
    const reconcile = () => reconcileOrderCancellation(cancellation.id, 0, async () => ({
      intent: async (id) => {
        const intent = await verify(id)
        return { ...intent, status: 'succeeded', amount_received: intent.amount, transfer_data: null, latest_charge: null, application_fee_amount: null }
      },
      cancel: async () => { throw new Error('Expected a captured payment') },
      refunds: async () => [],
      refund: async (intent, amount, cancellationId) => {
        expect(refunds.has(intent.id)).toBe(false)
        refunds.set(intent.id, amount)
        return { id: 're_' + intent.id, amount, currency: intent.currency, status: 'succeeded', metadata: { tipamiCancellationId: cancellationId } }
      },
    }))
    await reconcile()
    await reconcile()
    expect([...refunds.values()]).toEqual(shares.map(share => share.amountCents))
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    for (const share of shares)
      assertDatabaseHas('payments', { transaction_id: 'pi_' + share.id, status: 'refunded', refund_amount: share.amountCents })
    const guest = await myGroupCheckout(code, ANA)
    expect(guest).toMatchObject({ ok: true, data: {
      status: 'cancelled', trackingToken: null, receipt: { refundedCents: shares[1]!.amountCents },
      diners: shares.map(() => ({ status: 'refunded' })),
    } })
  })

  test('writes one order with every line, closes the group, and tells the kitchen whose dish is whose', async () => {
    const { code, businessId } = await filled()
    const result = await placeOrder(checkout(code)) as any

    expect(result.ok).toBe(true)
    assertDatabaseCount('orders', 1)
    const group = database.connection().query<{ id: number }, [string]>('SELECT id FROM group_orders WHERE code = ?').get(code)!
    assertDatabaseHas('orders', { id: result.orderId, group_order_id: group.id, total_amount: result.pricing.totalCents })
    assertDatabaseHas('group_orders', { code, status: 'ordered' })

    const items = database.connection()
      .query<{ product_name: string, quantity: number, price: number, special_instructions: string }, [number]>('SELECT product_name, quantity, price, special_instructions FROM order_items WHERE order_id = ? ORDER BY id')
      .all(result.orderId)
    expect(items).toEqual([
      { product_name: 'A Dish', quantity: 1, price: 1000, special_instructions: '' },
      { product_name: 'A Bowl', quantity: 2, price: 1700, special_instructions: 'no onions' },
      { product_name: 'A Side', quantity: 3, price: 400, special_instructions: '' },
    ])

    const board = await boardFor('a-shop')
    const ticket = [...board!.active, ...board!.completed].find(order => order.id === result.orderId)!
    expect(ticket.items.map(item => [item.person, item.name, item.quantity])).toEqual([['Chris', 'A Dish', 1], ['Ana', 'A Bowl', 2], ['Ben', 'A Side', 3]])
    expect(businessId).toBeGreaterThan(0)

    const ledger = database.connection().query<{ total: number }, [number]>('SELECT SUM(amount_cents) AS total FROM ledger_entries WHERE order_id = ?').get(result.orderId)!
    expect(ledger.total).toBe(result.pricing.totalCents)
  })

  test('is the host\'s to do, at the restaurant it was started at, and never at a table', async () => {
    const { code } = await filled()
    database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1, offers_pickup: 1 })])

    expect(await placeOrder(checkout(code, ANA))).toMatchObject({ ok: false, code: 'group_unavailable' })
    expect(await placeOrder(checkout(code, STRANGER))).toMatchObject({ ok: false, code: 'group_unavailable' })
    expect(await placeOrder(checkout(code, { businessSlug: 'other-shop' }))).toMatchObject({ ok: false, code: 'group_unavailable' })
    expect(await placeOrder(checkout(code, { fulfilment: 'dine_in' }))).toMatchObject({ ok: false })
    expect(await placeOrder(checkout('f'.repeat(32)))).toMatchObject({ ok: false, code: 'group_unavailable' })
    assertDatabaseCount('orders', 0)
    assertDatabaseHas('group_orders', { code, status: 'open' })
  })

  test('with nothing in it is an order with nothing in it', async () => {
    seedShop()
    const { code } = await start()

    expect(await placeOrder(checkout(code))).toMatchObject({ ok: false, reason: 'An order needs at least one item.' })
    assertDatabaseCount('orders', 0)
  })

  test('a dish that needs a choice nobody made is refused for the whole order, as it would be for one person', async () => {
    const { sized } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: sized, quantity: 1 }])

    const result = await placeOrder(checkout(code)) as any
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/needs a choice/)
    assertDatabaseHas('group_orders', { code, status: 'open' })
  })

  test('once placed, takes no more changes, and shows the tracking link to the host alone', async () => {
    const { code, dish } = await filled()
    const result = await placeOrder(checkout(code)) as any

    expect(await put(code, ANA, 'Ana', [{ productId: dish, quantity: 9 }])).toMatchObject({ ok: false, status: 409 })
    expect(await removeGroupLine(code, 1, HOST)).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, HOST, 'open')).toMatchObject({ ok: false, status: 409 })
    expect(await placeOrder(checkout(code))).toMatchObject({ ok: false, code: 'group_unavailable' })
    assertDatabaseCount('orders', 1)

    expect((await readGroupOrder(code, 'a-shop', HOST) as any).data).toMatchObject({ status: 'ordered', trackingToken: result.trackingToken })
    expect((await readGroupOrder(code, 'a-shop', ANA) as any).data).toMatchObject({ status: 'ordered', trackingToken: null })
  })

  test('a retried attempt is the same order, not a second one', async () => {
    const { code } = await filled()
    const placementKey = crypto.randomUUID()

    const first = await placeOrder(checkout(code, { placementKey })) as any
    const again = await placeOrder(checkout(code, { placementKey })) as any

    expect(first.ok).toBe(true)
    expect(again).toMatchObject({ ok: true, orderId: first.orderId, trackingToken: first.trackingToken, replayed: true })
    assertDatabaseCount('orders', 1)
  })

  test('the attempt\'s fingerprint names the group only when there is one', () => {
    const plain = { businessSlug: 'a-shop', fulfilment: 'pickup' as const, lines: [{ productId: 1, quantity: 1 }] }

    expect(placementFingerprint({ ...plain, groupCode: undefined })).toBe(placementFingerprint(plain))
    expect(placementFingerprint({ ...plain, groupCode: 'a'.repeat(32) })).not.toBe(placementFingerprint(plain))
    expect(placementFingerprint({ ...plain, groupCode: 'a'.repeat(32) })).not.toBe(placementFingerprint({ ...plain, groupCode: 'b'.repeat(32) }))
  })
})
