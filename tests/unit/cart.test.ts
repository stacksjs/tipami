import { afterAll, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { basketLineName, matchesPreset, optionSummary } from '../../app/Shared/commerce-extensions'
import { cartHandlers, newFlow } from '../../resources/functions/cart'
import type { DoorPhoto } from '../../resources/lib/cart/core'

/**
 * Ordering, now that it happens on the restaurant's own page.
 *
 * These are the rules a customer runs into without knowing they exist: a
 * required choice that has to be answered, a maximum that has to hold, and a
 * minus button that has to take one off the thing they just added rather than
 * off some other line of the same dish configured differently. Every one of
 * them fails silently - the basket simply holds something other than what was
 * asked for, and nobody finds out until the food arrives.
 *
 * The server re-checks all of it at placement, so none of this is what keeps a
 * bad order out of the kitchen. It is what keeps the basket honest while
 * somebody is still filling it.
 *
 * Prices here are only what goes on a button. Every total a customer agrees to
 * comes from `/api/orders/quote`, which runs the same `priceOrder` that
 * placement runs - see tests/unit/pricing.test.ts for that.
 */

/** A signal, as the page hands them over: a getter with a `set`. */
function signal<T>(initial: T): any {
  let value = initial
  const read: any = () => value
  read.set = (next: T) => { value = next }

  return read
}

/*
 * A menu with the shapes that matter: a dish with nothing to choose, one with
 * a required single-choice group, and one with an optional group that allows
 * two of its three options.
 */
const PLAIN = {
  id: 1,
  name: 'Focaccia',
  priceCents: 600,
  photo: '',
  photoBlur: '',
  allergens: ['gluten'],
  groups: [],
}

const SIZED = {
  id: 2,
  name: 'Cacio e Pepe',
  priceCents: 1900,
  photo: '',
  photoBlur: '',
  allergens: [],
  groups: [{
    id: 10,
    name: 'Portion',
    description: '',
    min: 1,
    max: 1,
    options: [
      { id: 100, name: 'Regular', priceDeltaCents: 0, isDefault: true },
      { id: 101, name: 'Large', priceDeltaCents: 500, isDefault: false },
    ],
  }],
}

const TOPPED = {
  id: 3,
  name: 'Margherita',
  priceCents: 1400,
  photo: '',
  photoBlur: '',
  allergens: [],
  groups: [{
    id: 20,
    name: 'Extras',
    description: '',
    min: 0,
    max: 2,
    options: [
      { id: 200, name: 'Olives', priceDeltaCents: 150, isDefault: false },
      { id: 201, name: 'Anchovy', priceDeltaCents: 250, isDefault: false },
      { id: 202, name: 'Basil', priceDeltaCents: 100, isDefault: false },
    ],
  }],
}

const MENU = {
  business: {
    name: 'Nonna Pia',
    currency: 'usd',
    offersDelivery: true,
    offersPickup: true,
    offersDineIn: false,
  },
  sections: [{ name: 'Pasta', items: [PLAIN, SIZED, TOPPED] }],
}

function build() {
  const page = {
    slug: 'nonna-pia',
    menu: signal<any>(MENU),
    cart: signal<any[]>([]),
    cartOpen: signal(false),
    config: signal<any>(null),
    checkout: signal<any>({ fulfilment: 'pickup', tipCents: 0, note: '', address: null, addressLine: '', addressLabel: '', addressError: '' }),
    addresses: signal<any[]>([]),
    quote: signal<any>(null),
    placed: signal<any>(null),
    cartError: signal(''),
    flow: signal<any>(newFlow()),
  }

  return { page, cart: cartHandlers(page) }
}

test('closed kitchens never promise immediate pickup or delivery before the buyer chooses a slot', () => {
  const { cart, page } = build()
  const slot = '2026-11-29T19:30:00.000Z'
  for (const fulfilment of ['pickup', 'delivery']) {
    const orderTimes = { state: 'closed', timeZone: 'America/Los_Angeles', days: [{ date: '2026-11-29', slots: [slot] }] }
    page.checkout.set({ ...page.checkout(), fulfilment, scheduledFor: '', orderTimes })
    expect(cart.timeLabel()).toBe('Choose a time')
    page.checkout.set({ ...page.checkout(), scheduledFor: slot })
    expect(cart.timeLabel()).toContain('11:30 AM')
    page.checkout.set({ ...page.checkout(), scheduledFor: '', orderTimes: { ...orderTimes, days: [] } })
    expect(cart.timeLabel()).toBe('')
  }
})

/** localStorage, small enough to read and to assert against. */
function fakeStorage() {
  const held = new Map<string, string>()

  return {
    held,
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => { held.set(key, String(value)) },
    removeItem: (key: string) => { held.delete(key) },
  }
}

let storage: ReturnType<typeof fakeStorage>

const CART_KEY = 'tipami.cart.nonna-pia'

/** A basket as it would have been written, `age` milliseconds ago. */
function writeStoredCart(lines: any[], age = 0, key = CART_KEY): void {
  storage.setItem(key, JSON.stringify({ savedAt: Date.now() - age, lines }))
}

function storedCart(key = CART_KEY): any {
  const raw = storage.getItem(key)

  return raw ? JSON.parse(raw) : null
}

/*
 * Adding a line asks the server to re-price the basket. The quote is covered
 * by its own tests; here it only has to not be a network call.
 */
const originalGlobals = {
  document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
  localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
  fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
}

beforeEach(() => {
  storage = fakeStorage()
  ;(globalThis as any).document = { cookie: 'X-CSRF-Token=checkout-fixture' }
  ;(globalThis as any).localStorage = storage
  ;(globalThis as any).fetch = async () => new Response(JSON.stringify({ data: null }), { status: 200 })
})

afterAll(() => {
  for (const [key, desc] of Object.entries(originalGlobals)) {
    if (desc)
      Object.defineProperty(globalThis, key, desc)
    else
      Reflect.deleteProperty(globalThis, key)
  }
})

describe('adding from a menu row', () => {
  test('a dish with nothing to choose goes straight in', () => {
    const { page, cart } = build()

    cart.addOne(PLAIN.id)

    expect(page.cart().length).toBe(1)
    expect(page.cart()[0].name).toBe('Focaccia')
    // No drawer: there is nothing in it to answer.
    expect(page.config()).toBe(null)
  })

  test('a dish with a required choice opens instead of guessing', () => {
    const { page, cart } = build()

    cart.addOne(SIZED.id)

    // Adding it blind would put a line in the basket that the server refuses
    // at placement - and the refusal would arrive at the end, on the order,
    // rather than at the row that caused it.
    expect(page.cart().length).toBe(0)
    expect(page.config().item.name).toBe('Cacio e Pepe')
  })

  test('the second one skips the drawer', () => {
    const { page, cart } = build()

    cart.openItem(SIZED.id)
    cart.addConfigured()
    cart.addOne(SIZED.id)

    // The choices were made once already; asking again is the slower answer
    // to "the same again".
    expect(page.cart().length).toBe(1)
    expect(page.cart()[0].quantity).toBe(2)
    expect(page.config()).toBe(null)
  })

  test('an id that is not on this menu does nothing', () => {
    const { page, cart } = build()

    cart.addOne(9999)

    expect(page.cart().length).toBe(0)
    expect(page.config()).toBe(null)
  })
})

describe('the number on a menu row', () => {
  test('counts every line of that dish', () => {
    const { cart } = build()

    // Two of the same pizza, configured differently: two lines to cook, one
    // row on the menu, and the number on it answers "how many am I getting".
    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 200)
    cart.addConfigured()

    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 201)
    cart.setConfigQuantity(3)
    cart.addConfigured()

    expect(cart.qtyOf(TOPPED.id)).toBe(4)
  })

  test('is zero for a dish that is not in the basket', () => {
    const { cart } = build()

    cart.addOne(PLAIN.id)

    expect(cart.qtyOf(SIZED.id)).toBe(0)
  })
})

describe('taking one back off', () => {
  test('takes it off the line that was added last', () => {
    const { page, cart } = build()

    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 200)
    cart.addConfigured()

    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 201)
    cart.setConfigQuantity(2)
    cart.addConfigured()

    cart.removeOne(TOPPED.id)

    expect(cart.menuQuantityName(TOPPED.id)).toBe('Margherita · Anchovy')

    // Pressing plus then minus should undo what was just done, rather than
    // quietly editing an older line configured some other way.
    expect(page.cart()[0].labels).toEqual(['Olives'])
    expect(page.cart()[0].quantity).toBe(1)
    expect(page.cart()[1].quantity).toBe(1)

    cart.removeOne(TOPPED.id)
    expect(cart.menuQuantityName(TOPPED.id)).toBe('Margherita · Olives')
    cart.removeOne(TOPPED.id)
    expect(cart.menuQuantityName(TOPPED.id)).toBe('Margherita')
  })

  test('the last one removes the line rather than leaving a zero', () => {
    const { page, cart } = build()

    cart.addOne(PLAIN.id)
    cart.removeOne(PLAIN.id)

    expect(page.cart()).toEqual([])
  })

  test('does nothing for a dish that was never added', () => {
    const { page, cart } = build()

    cart.addOne(PLAIN.id)
    cart.removeOne(SIZED.id)

    expect(page.cart().length).toBe(1)
  })
})

describe('choosing options', () => {
  test('a required group starts on its default', () => {
    const { page, cart } = build()

    cart.openItem(SIZED.id)

    // Otherwise the commonest order needs an answer to a question with an
    // obvious one.
    expect(page.config().choices[10]).toEqual([100])
  })

  test('a single-choice group swaps rather than accumulates', () => {
    const { page, cart } = build()

    cart.openItem(SIZED.id)
    cart.toggleChoice(SIZED.groups[0], 101)

    expect(page.config().choices[10]).toEqual([101])
  })

  test('the last choice in a required group cannot be unticked', () => {
    const { page, cart } = build()

    cart.openItem(SIZED.id)
    cart.toggleChoice(SIZED.groups[0], 100)

    // Emptying it would leave a basket the server refuses, and the refusal
    // would arrive at placement rather than here.
    expect(page.config().choices[10]).toEqual([100])
  })

  test('basket summaries distinguish different options with the same name', () => {
    expect(optionSummary({ labels: ['Hot', 'Hot', 'Hot'], modifierIds: [4, 5, 4] })).toBe('2× Hot, Hot')
    expect(optionSummary({ labels: ['Olives', 'Olives'], modifierIds: [5, 5] })).toBe('2× Olives')
    expect(optionSummary({ labels: ['Olives'] })).toBe('Olives')
  })

  test('quantity controls describe the configured dish and any kitchen instructions', () => {
    const line = { name: 'Pizza', labels: ['Basil', 'Basil'], modifierIds: [7, 7], notes: 'No garlic' }
    const { cart } = build()
    expect(cart.addOneNamed(basketLineName({ ...line, notes: 'Box $$' }))).toBe('One more Pizza · 2× Basil · Box $$')
    expect(basketLineName(line)).toBe('Pizza · 2× Basil · No garlic')
    expect(basketLineName(line, 'Lou')).toBe('Lou · Pizza · 2× Basil · No garlic')
    expect(basketLineName({ name: 'Pizza', labels: [], notes: '  ' })).toBe('Pizza')
  })

  test('popular combinations ignore tap order but account for every portion and group', () => {
    const preset = { choices: { 1: [4, 5, 4], 2: [] } }
    const chosen = { 1: [5, 4, 4] }
    expect(matchesPreset(chosen, preset)).toBe(true)
    expect(chosen[1]).toEqual([5, 4, 4])
    expect(preset.choices[1]).toEqual([4, 5, 4])
    expect(matchesPreset({ 1: [4, 5, 5] }, preset)).toBe(false)
    expect(matchesPreset({ ...chosen, 2: [6] }, preset)).toBe(false)
    expect(matchesPreset({ ...chosen, 3: [7] }, preset)).toBe(false)
    expect(matchesPreset({}, { choices: {} })).toBe(false)
  })

  test('a popular combination is only pressed while the exact extras are selected', () => {
    const { page, cart } = build()
    const group = { ...TOPPED.groups[0]!, allowsQuantity: true }
    page.menu.set({ ...MENU, sections: [{ name: 'Pizza', items: [{ ...TOPPED, groups: [group] }] }] })
    cart.openItem(TOPPED.id)
    const plain = { choices: { [group.id]: [] } }
    const double = { choices: { [group.id]: [200, 200] } }
    expect(cart.isPresetActive(plain)).toBe(true)
    cart.toggleChoice(group, 200, 1)
    expect(cart.isPresetActive(plain)).toBe(false)
    expect(cart.isPresetActive(double)).toBe(false)
    cart.toggleChoice(group, 200, 1)
    expect(cart.isPresetActive(double)).toBe(true)
    cart.toggleChoice(group, 200, -1)
    expect(cart.isPresetActive(double)).toBe(false)
  })

  test('repeatable extras count toward the group limits and the price of each portion', () => {
    const { page, cart } = build()
    const group = { ...TOPPED.groups[0]!, min: 2, allowsQuantity: true }
    page.menu.set({ ...MENU, sections: [{ name: 'Pizza', items: [{ ...TOPPED, groups: [group] }] }] })
    cart.openItem(TOPPED.id)
    cart.toggleChoice(group, 200, 1)
    expect(cart.firstMissingGroup()?.id).toBe(group.id)
    cart.toggleChoice(group, 200, 1)
    cart.toggleChoice(group, 201, 1)
    expect(page.config().choices[group.id]).toEqual([200, 200])
    expect(cart.groupProgress(group).atMax).toBe(true)
    cart.toggleChoice(group, 200, -1)
    cart.toggleChoice(group, 201, -1)
    expect(page.config().choices[group.id]).toEqual([200])
    cart.toggleChoice(group, 200, 1)
    cart.setConfigQuantity(2)
    expect(cart.configPrice()).toBe('$34.00')
    cart.addConfigured()
    expect(page.cart()[0]).toMatchObject({ quantity: 2, modifierIds: [200, 200] })
    expect(cart.cartSubtotal()).toBe('$34.00')
  })

  test('an optional group can be emptied', () => {
    const { page, cart } = build()

    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 200)
    cart.toggleChoice(TOPPED.groups[0], 200)

    expect(page.config().choices[20]).toEqual([])
  })

  test('a maximum holds', () => {
    const { page, cart } = build()

    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 200)
    cart.toggleChoice(TOPPED.groups[0], 201)
    cart.toggleChoice(TOPPED.groups[0], 202)

    expect(page.config().choices[20]).toEqual([200, 201])
  })

  test('closing the drawer changes nothing', () => {
    const { page, cart } = build()

    cart.addOne(PLAIN.id)
    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 200)
    cart.closeItem()

    // Somebody who opens an item, changes their mind and closes it again has
    // not ordered anything and should not have changed anything either.
    expect(page.cart().length).toBe(1)
    expect(page.config()).toBe(null)
  })

  test('a quantity change that lands after the drawer closed does not bring back a half-made dish', () => {
    const { page, cart } = build()

    cart.openItem(TOPPED.id)
    cart.closeItem()
    cart.setConfigQuantity(2)

    expect(page.config()).toBe(null)
  })
})

describe('what the button says it costs', () => {
  test('includes what the options add, per item', () => {
    const { cart } = build()

    cart.openItem(SIZED.id)
    cart.toggleChoice(SIZED.groups[0], 101)

    expect(cart.configPrice()).toBe('$24.00')
  })

  test('multiplies by how many', () => {
    const { cart } = build()

    cart.openItem(SIZED.id)
    cart.toggleChoice(SIZED.groups[0], 101)
    cart.setConfigQuantity(2)

    expect(cart.configPrice()).toBe('$48.00')
  })

  test('a basket line shows what that line costs', () => {
    const { page, cart } = build()

    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 200)
    cart.toggleChoice(TOPPED.groups[0], 201)
    cart.setConfigQuantity(2)
    cart.addConfigured()

    // 1400 + 150 + 250, twice.
    expect(cart.linePrice(page.cart()[0])).toBe('$36.00')
  })

  test('quantity cannot be dragged below one or into absurdity', () => {
    const { page, cart } = build()

    cart.openItem(PLAIN.id)
    cart.setConfigQuantity(0)
    expect(page.config().quantity).toBe(1)

    cart.setConfigQuantity(999)
    expect(page.config().quantity).toBe(50)
  })
})

describe('adding what the drawer shows', () => {
  test('refuses while a required group is unanswered', () => {
    const { page, cart } = build()

    cart.openItem(SIZED.id)
    // Reach past `toggleChoice`, which will not empty a required group, to the
    // state a menu with no default would start in.
    cart.setConfig('choices', { 10: [] })
    cart.addConfigured()

    expect(page.cart().length).toBe(0)
    expect(page.config().error).toContain('Portion')
  })

  test('carries the chosen ids, their names and the note', () => {
    const { page, cart } = build()

    cart.openItem(TOPPED.id)
    cart.toggleChoice(TOPPED.groups[0], 201)
    cart.setConfig('note', 'well done please')
    cart.addConfigured()

    const line = page.cart()[0]

    // The ids are what the server prices; the names are so the basket can say
    // what it holds without going back to the menu for every row.
    expect(line.modifierIds).toEqual([201])
    expect(line.labels).toEqual(['Anchovy'])
    expect(line.notes).toBe('well done please')
  })

  test('a note longer than the column is cut, not dropped', () => {
    const { page, cart } = build()

    cart.addOne(PLAIN.id)
    cart.setLineNote(0, 'x'.repeat(400))

    // The API takes 300 characters. Losing the note entirely because it was
    // long is worse than losing its tail.
    expect(page.cart()[0].notes.length).toBe(300)
  })
})

describe('the basket', () => {
  test('identical dishes keep independent keys through restoration, edits and removal', () => {
    const first = build()
    for (let count = 0; count < 2; count++) {
      first.cart.openItem(TOPPED.id)
      first.cart.toggleChoice(TOPPED.groups[0], 201)
      first.cart.addConfigured()
    }
    const { page, cart } = build()
    cart.restoreCart()
    for (const lines of [first.page.cart(), page.cart()]) {
      expect(lines).toHaveLength(2)
      expect(lines[0].rowKey).toBeDefined()
      expect(lines[1].rowKey).toBeDefined()
      expect(lines[1].rowKey).not.toBe(lines[0].rowKey)
    }
    const remaining = page.cart()[1].rowKey
    cart.setLineQuantity(1, 2)
    cart.setLineNote(1, 'Extra basil')
    cart.setLineQuantity(0, 0)
    expect(page.cart()).toMatchObject([{ rowKey: remaining, quantity: 2, notes: 'Extra basil' }])
    cart.addOne(PLAIN.id)
    expect(page.cart()[1].rowKey).not.toBe(remaining)
  })

  test('a quantity of zero removes the line', () => {
    const { page, cart } = build()

    cart.addOne(PLAIN.id)
    cart.setLineQuantity(0, 0)

    expect(page.cart()).toEqual([])
  })

  test('clearing empties the quote with it', () => {
    const { page, cart } = build()

    cart.addOne(PLAIN.id)
    page.quote.set({ totalCents: 600 })
    cart.clearCart()

    // A total left behind on an empty basket is a number from a basket that no
    // longer exists.
    expect(page.cart()).toEqual([])
    expect(page.quote()).toBe(null)
  })
})

describe('how the food is got', () => {
  test('offers only what this kitchen does', () => {
    const { cart } = build()

    expect(cart.fulfilmentChoices().map((choice: any) => choice.value)).toEqual(['delivery', 'pickup'])
  })

  test('offers nothing before the menu has arrived', () => {
    const { page, cart } = build()

    page.menu.set(null)

    expect(cart.fulfilmentChoices()).toEqual([])
  })
})

describe('wording', () => {
  test('names what a dish contains', () => {
    const { cart } = build()

    expect(cart.allergenLine(['gluten', 'dairy'])).toBe('Contains gluten, dairy')
  })

  test('says whether a group must be answered', () => {
    const { cart } = build()

    expect(cart.groupRule(SIZED.groups[0])).toBe('required')
    expect(cart.groupRule(TOPPED.groups[0])).toBe('optional, up to 2')
  })

  test('shows what an option adds, and stays quiet when it adds nothing', () => {
    const { cart } = build()

    expect(cart.optionPrice({ priceDeltaCents: 500 })).toBe(' +$5.00')
    expect(cart.optionPrice({ priceDeltaCents: 0 })).toBe('')
  })
})

/**
 * A basket that survives a reload.
 *
 * It used to live only in the page's own memory, so refreshing the menu - or
 * following a link to the reviews and coming back - emptied it without saying
 * so. What is written back has to be worth restoring, though: a basket priced
 * off a menu that has since changed is a decision somebody never made.
 */
describe('a basket kept between visits', () => {
  test('is written under this restaurant\'s own key', () => {
    const { cart } = build()

    cart.addOne(PLAIN.id)

    // Two restaurants are two baskets. Sharing one key would serve half an
    // order from one place under another's name.
    expect(storedCart().lines.length).toBe(1)
    expect(storage.getItem('tipami.cart.other-place')).toBe(null)
  })

  test('a saved delivery choice follows the current menu and never carries over an address', () => {
    const first = build()
    first.cart.addOne(PLAIN.id)
    first.cart.setFulfilment('delivery')
    const next = build()
    next.cart.restoreCart()
    expect(next.page.checkout()).toMatchObject({ fulfilment: 'delivery', address: null })

    const pickupOnly = build()
    pickupOnly.page.menu.set({ ...MENU, business: { ...MENU.business, offersDelivery: false } })
    pickupOnly.cart.restoreCart()
    expect(pickupOnly.page.checkout().fulfilment).toBe('pickup')
    expect(storedCart().fulfilment).toBe('pickup')
  })

  test('changing time or fulfilment in an older tab preserves a newer pending checkout', () => {
    const { cart } = build()
    cart.addOne(PLAIN.id)
    const pending = { ...storedCart(), placementKey: crypto.randomUUID(), attemptPending: true }
    storage.setItem(CART_KEY, JSON.stringify(pending))

    cart.setFulfilment('delivery')
    expect(storedCart()).toEqual(pending)
    cart.setOrderDay('2027-02-02')
    cart.setOrderTime('2027-02-02T19:00:00.000Z')
    expect(storedCart()).toEqual(pending)
    cart.chooseTime('standard')
    expect(storedCart()).toEqual(pending)
  })

  test('a changed basket replaces existing lines without rewriting the other tab’s snapshot', () => {
    const { cart, page } = build()
    cart.addOne(PLAIN.id)
    writeStoredCart([{ productId: PLAIN.id, quantity: 3, modifierIds: [], notes: 'Sleeve' }])
    const source = storage.getItem(CART_KEY)
    cart.syncFromStorage(CART_KEY + '.tab.1')
    expect(cart.qtyOf(PLAIN.id)).toBe(1)
    cart.syncFromStorage(CART_KEY)
    expect(page.cart()).toMatchObject([{ productId: PLAIN.id, quantity: 3, notes: 'Sleeve' }])
    expect(storage.getItem(CART_KEY)).toBe(source)
    storage.removeItem(CART_KEY)
    cart.syncFromStorage()
    expect(page.cart()).toEqual([])
    expect(page.quote()).toBeNull()
  })

  test('a stale tab cannot submit or clear a basket while another tab is awaiting its receipt', async () => {
    const { cart, page } = build()
    const submissions: string[] = []
    ;(globalThis as any).fetch = async (url: string) => {
      if (url === '/api/orders')
        submissions.push(url)
      return Response.json({ data: url.endsWith('/quote') ? { totalCents: 600 } : null })
    }
    cart.addOne(PLAIN.id)
    await Bun.sleep(0)
    expect(page.quote()).toMatchObject({ totalCents: 600 })
    const pending = { ...storedCart(), attemptPending: true }
    storage.setItem(CART_KEY, JSON.stringify(pending))

    await cart.placeOrder()
    expect(submissions).toEqual([])
    expect(page.cartError()).toContain('another tab')
    expect(page.checkout().placing).toBeFalsy()
    cart.clearCart()
    expect(storedCart()).toEqual(pending)
  })

  test('comes back with its quantities, options and notes', () => {
    const first = build()

    first.cart.openItem(TOPPED.id)
    first.cart.toggleChoice(TOPPED.groups[0], 201)
    first.cart.setConfig('note', 'well done please')
    first.cart.setConfigQuantity(2)
    first.cart.addConfigured()

    // A second page, the same browser: everything is gone but what was written.
    const { page, cart } = build()

    expect(page.cart()).toEqual([])

    cart.restoreCart()

    const line = page.cart()[0]

    expect(page.cart().length).toBe(1)
    expect(line.name).toBe('Margherita')
    expect(line.quantity).toBe(2)
    expect(line.modifierIds).toEqual([201])
    expect(line.labels).toEqual(['Anchovy'])
    expect(line.notes).toBe('well done please')
  })

  test('waits for the menu, because the rows are read against it', async () => {
    const { page, cart } = build()

    page.menu.set(null)
    writeStoredCart([{ productId: PLAIN.id, quantity: 1, modifierIds: [], notes: '' }])

    ;(globalThis as any).fetch = async (url: string) => new Response(
      JSON.stringify({ data: String(url).includes('/menu') ? MENU : [] }),
      { status: 200 },
    )

    // Restoring first would put lines on the screen that cannot say what they
    // cost: `linePrice` and the row steppers both go through `itemById`.
    await cart.load()

    expect(page.menu()).not.toBe(null)
    expect(cart.linePrice(page.cart()[0])).toBe('$6.00')
  })

  test('is priced off today\'s menu, not the one it was filled from', () => {
    const { page, cart } = build()

    // Focaccia has gone up since this was written.
    writeStoredCart([{ productId: PLAIN.id, quantity: 1, unitCents: 300, modifierIds: [], notes: '' }])

    cart.restoreCart()

    expect(page.cart()[0].unitCents).toBe(600)
  })

  test('is dropped once it is older than a day', () => {
    const { page, cart } = build()

    writeStoredCart([{ productId: PLAIN.id, quantity: 1, modifierIds: [], notes: '' }], 25 * 60 * 60 * 1000)

    cart.restoreCart()

    // A stale basket looks like a decision somebody made, and they made it
    // about a menu that has moved since. Empty is the honest answer.
    expect(page.cart()).toEqual([])
    expect(storage.getItem(CART_KEY)).toBe(null)
  })

  test('keeps what is still on the menu when a dish has come off it', () => {
    const { page, cart } = build()

    writeStoredCart([
      { productId: 9999, name: 'Bucatini', quantity: 2, modifierIds: [], notes: '' },
      { productId: PLAIN.id, quantity: 1, modifierIds: [], notes: '' },
    ])

    cart.restoreCart()

    // Refusing the whole basket over one delisted side throws away more than
    // the kitchen did.
    expect(page.cart().length).toBe(1)
    expect(page.cart()[0].name).toBe('Focaccia')
    expect(storedCart().lines.length).toBe(1)
  })

  test('drops an option that has come off a dish, keeping the dish', () => {
    const { page, cart } = build()

    writeStoredCart([{ productId: TOPPED.id, quantity: 1, modifierIds: [200, 777], notes: '' }])

    cart.restoreCart()

    // The server prices from the menu it has; an id it no longer knows would
    // be refused at placement, after the basket had been shown as orderable.
    expect(page.cart()[0].modifierIds).toEqual([200])
    expect(page.cart()[0].labels).toEqual(['Olives'])
  })

  test('a reordered dish retains repeated extras and counts each surcharge once after reopening', () => {
    writeStoredCart([{ productId: TOPPED.id, quantity: 2, unitCents: 1700, modifierIds: [200, 200], notes: 'No salt' }])
    for (let visit = 0; visit < 2; visit++) {
      const { page, cart } = build()
      cart.restoreCart()
      expect(page.cart()[0].modifierIds).toEqual([200, 200])
      expect(page.cart()[0].labels).toEqual(['Olives', 'Olives'])
      expect(page.cart()[0].unitCents).toBe(1400)
      expect(storedCart().lines[0].unitCents).toBe(1700)
      expect(cart.cartSubtotal()).toBe('$34.00')
    }
  })

  test('leaves nothing behind when every dish has gone', () => {
    const { page, cart } = build()

    writeStoredCart([{ productId: 9999, quantity: 1, modifierIds: [], notes: '' }])

    cart.restoreCart()

    expect(page.cart()).toEqual([])
    expect(storage.getItem(CART_KEY)).toBe(null)
  })

  test('survives nothing but nonsense in the slot', () => {
    const { page, cart } = build()

    storage.setItem(CART_KEY, 'not json')

    cart.restoreCart()

    expect(page.cart()).toEqual([])
    expect(storage.getItem(CART_KEY)).toBe(null)
  })

  test('is forgotten when the basket is emptied', () => {
    const { cart } = build()

    cart.addOne(PLAIN.id)
    cart.clearCart()

    expect(storage.getItem(CART_KEY)).toBe(null)
  })

  test('clears the submitted lines and opens the next basket independently of the receipt', async () => {
    const { page, cart } = build()
    const submitted: Array<{ lines: Array<{ productId: number, quantity: number }>, tipCents: number, notes: string, placementKey: string }> = []

    ;(globalThis as any).fetch = async (url: string, request?: RequestInit) => {
      if (url.endsWith('/order-times'))
        return Response.json({ data: null })
      if (url === '/api/orders/quote')
        return Response.json({ data: { totalCents: 600 } })

      submitted.push(JSON.parse(String(request?.body)))
      return Response.json({ data: { orderId: submitted.length, trackingToken: `receipt-${submitted.length}` } }, { status: 201 })
    }

    // Delivered, because a tip is the courier's and a pickup has none.
    page.checkout.set({ ...page.checkout(), fulfilment: 'delivery', address: { id: 5 } })
    cart.addOne(PLAIN.id)
    cart.setTip(200)
    cart.setCheckout('note', 'Extra napkins')
    cart.openCart()
    await Bun.sleep(0)
    await cart.placeOrder()

    expect(page.placed()).toMatchObject({ orderId: 1, trackingToken: 'receipt-1' })
    expect(page.cart()).toEqual([])
    expect(page.quote()).toBe(null)
    expect(storedCart()).toBe(null)
    expect(cart.qtyOf(PLAIN.id)).toBe(0)

    cart.closeCart()
    cart.addOne(TOPPED.id)
    cart.addConfigured()
    cart.openCart()
    await Bun.sleep(0)
    expect(page.placed()).toBe(null)
    expect(storedCart().lines.map((line: { productId: number }) => line.productId)).toEqual([TOPPED.id])
    await cart.placeOrder()

    expect(page.placed()).toMatchObject({ orderId: 2, trackingToken: 'receipt-2' })
    expect(submitted[0]!.placementKey).not.toBe(submitted[1]!.placementKey)
    expect(submitted).toMatchObject([
      { lines: [{ productId: PLAIN.id, quantity: 1 }], tipCents: 200, notes: 'Extra napkins' },
      { lines: [{ productId: TOPPED.id, quantity: 1 }], tipCents: 0, notes: '' },
    ])
  })

  test('asks the buyer to review an updated total after the order price changes', async () => {
    const { page, cart } = build()
    const submittedTotals: number[] = []
    let currentTotal = 600
    const changedMessage = 'The order total changed. Review the updated total before placing your order.'
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/order-times'))
        return Response.json({ data: null })
      if (url === '/api/orders/quote')
        return Response.json({ data: { totalCents: currentTotal } })

      const { expectedTotalCents } = JSON.parse(String(init?.body))
      submittedTotals.push(expectedTotalCents)
      if (expectedTotalCents !== currentTotal)
        return Response.json({ code: 'order_total_changed', message: changedMessage }, { status: 422 })
      return Response.json({ data: { orderId: 7, trackingToken: 'updated-total-receipt' } }, { status: 201 })
    }

    cart.addOne(PLAIN.id)
    cart.openCart()
    await Bun.sleep(0)
    expect(page.quote()).toMatchObject({ totalCents: 600 })
    currentTotal = 750
    await cart.placeOrder()

    expect(submittedTotals).toEqual([600])
    expect(page.quote()).toMatchObject({ totalCents: 750 })
    expect(page.flow().step).toBe('checkout')
    expect(page.cartError()).toBe(changedMessage)
    expect(page.checkout().attemptPending).toBe(false)
    expect(cart.qtyOf(PLAIN.id)).toBe(1)
    expect(page.placed()).toBe(null)

    await cart.placeOrder()
    expect(submittedTotals).toEqual([600, 750])
    expect(page.placed()).toMatchObject({ orderId: 7 })
  })

  test('applies and removes the available credit, then places the reviewed wallet amount', async () => {
    const { cart, page } = build()
    const quotes: number[] = []
    const placements: Record<string, unknown>[] = []
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/order-times'))
        return Response.json({ data: null })
      const request = JSON.parse(String(init?.body))
      const credit = request.walletCreditCents ?? 0
      const pricing = {
        totalCents: 600, walletCreditAvailableCents: 650, walletCreditUsableCents: 600,
        ...(credit ? { walletCreditAppliedCents: credit, cashDueCents: 600 - credit } : {}),
      }
      if (url === '/api/orders/quote') {
        quotes.push(credit)
        return Response.json({ data: pricing })
      }
      placements.push(request)
      return Response.json({ data: { orderId: 7, trackingToken: 'wallet-receipt', pricing } }, { status: 201 })
    }

    cart.addOne(PLAIN.id)
    cart.openCart()
    await Bun.sleep(0)
    const initialQuotes = quotes.length
    await cart.toggleWalletCredit()
    expect(page.quote()).toMatchObject({ walletCreditAppliedCents: 600, cashDueCents: 0 })
    await cart.toggleWalletCredit()
    expect(page.quote().walletCreditAppliedCents).toBeUndefined()
    await cart.toggleWalletCredit()
    expect(quotes.slice(initialQuotes)).toEqual([600, 0, 600])
    await cart.placeOrder()
    expect(placements).toMatchObject([{ walletCreditCents: 600, expectedTotalCents: 600 }])
    expect(page.placed()).toMatchObject({ orderId: 7, pricing: { walletCreditAppliedCents: 600, cashDueCents: 0 } })
  })

  test('keeps the basket and asks the buyer to review again after wallet credit is spent elsewhere', async () => {
    const { cart, page } = build()
    let placementCount = 0
    let available = true
    const changed = 'Choose a wallet amount within your available credit and the order total.'
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/order-times'))
        return Response.json({ data: null })
      const request = JSON.parse(String(init?.body))
      if (url === '/api/orders/quote')
        return Response.json({ data: { totalCents: 600, ...(available ? {
          walletCreditAvailableCents: 200, walletCreditUsableCents: 200,
          ...(request.walletCreditCents ? { walletCreditAppliedCents: 200, cashDueCents: 400 } : {}),
        } : {}) } })
      placementCount++
      available = false
      return Response.json({ code: 'wallet_credit_amount', message: changed }, { status: 422 })
    }

    cart.addOne(PLAIN.id)
    cart.openCart()
    await Bun.sleep(0)
    await cart.toggleWalletCredit()
    expect(page.quote()).toMatchObject({ walletCreditAppliedCents: 200, cashDueCents: 400 })
    await cart.placeOrder()
    expect(page.quote()).toEqual({ totalCents: 600 })
    expect(page.cartError()).toBe(changed)
    expect(page.flow().step).toBe('checkout')
    expect(cart.qtyOf(PLAIN.id)).toBe(1)
    expect(placementCount).toBe(1)
    expect(page.placed()).toBeNull()
  })

  test.each(['lost', 'timeout'])('retains the submitted placement key and exact request after an uncertain response (%s)', async (failure) => {
    const { page, cart } = build()
    const requests: Array<Record<string, unknown>> = []
    const signals: Array<AbortSignal | null | undefined> = []
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      signals.push(init?.signal)
      if (url.startsWith('/api/checkout/attempts/'))
        return new Response(null, { status: 404 })
      if (url.endsWith('/order-times'))
        return Response.json({ data: null })
      if (url === '/api/orders/quote')
        return Response.json({ data: { totalCents: 600 } })

      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1)
        throw failure === 'timeout' ? new DOMException('Deadline', 'TimeoutError') : new Error('Connection lost')
      return Response.json({ data: { orderId: 7, trackingToken: 'original-receipt' } })
    }
    cart.addOne(PLAIN.id)
    cart.setCheckout('note', 'Original instructions')
    await Bun.sleep(0)
    await cart.placeOrder()
    expect(page.cartError()).toContain('not confirmed your order yet')
    expect(signals.length).toBeGreaterThanOrEqual(3)
    expect(signals.every(signal => signal instanceof AbortSignal)).toBe(true)
    const key = storedCart().placementKey
    expect(key).toBe(requests[0]!.placementKey)
    expect(storedCart().attemptPending).toBe(true)
    expect(page.checkout().attemptPending).toBe(true)
    cart.setCheckout('note', 'Changed instructions')
    cart.addOne(PLAIN.id)
    page.quote.set(null)
    await cart.placeOrder()

    expect(requests).toEqual([requests[0], requests[0]])
    expect(page.placed()).toMatchObject({ orderId: 7, trackingToken: 'original-receipt' })
    expect(storedCart()).toBe(null)
  })

  test('an order whose reply was lost can be confirmed from the same tab with no second submission', async () => {
    const { page, cart } = build()
    let posts = 0
    ;(globalThis as any).fetch = async (url: string) => {
      if (url.endsWith('/order-times'))
        return Response.json({ data: null })
      if (url === '/api/orders/quote')
        return Response.json({ data: { totalCents: 600 } })
      if (url.startsWith('/api/checkout/attempts/'))
        return Response.json({ data: { state: 'succeeded', receipt: { orderId: 11, trackingToken: 'found' } } })
      posts++
      throw new TypeError('Response lost')
    }
    cart.addOne(PLAIN.id)
    await Bun.sleep(0)
    await cart.placeOrder()
    expect(page.checkout().attemptPending).toBe(true)
    await cart.placeOrder()
    expect(page.placed()).toMatchObject({ orderId: 11, trackingToken: 'found' })
    expect(posts).toBe(1)
  })

  test('recovers an unanswered placement after reload without submitting or repricing the order', async () => {
    ;(globalThis as any).document.documentElement = { lang: 'de' }
    const placementKey = crypto.randomUUID()
    const { cart, page } = build()
    storage.setItem(CART_KEY, JSON.stringify({ placementKey, attemptPending: true, savedAt: Date.now(), lines: [] }))
    const requests: string[] = []
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      requests.push(url)
      if (url === '/api/businesses/nonna-pia/menu?locale=de')
        return Response.json({ data: MENU })
      if (url === `/api/checkout/attempts/${placementKey}`) {
        expect(init?.cache).toBe('no-store')
        return Response.json({ data: { state: 'payment_intent_created', receipt: { orderId: 12, trackingToken: 'restored-receipt', fulfilment: 'delivery' }, failure: null } })
      }
      return Response.json({ data: [] })
    }

    await cart.load()
    expect(page.placed()).toMatchObject({ orderId: 12, fulfilment: 'delivery', trackingToken: 'restored-receipt' })
    expect(page.cartOpen()).toBe(true)
    expect(storedCart()).toBe(null)
    expect(requests).not.toContain('/api/orders')
    expect(requests).not.toContain('/api/orders/quote')
  })

  test('a damaged basket and offline menu cannot hide a confirmed receipt', async () => {
    const placementKey = crypto.randomUUID()
    const { cart, page } = build()
    storage.setItem(CART_KEY, JSON.stringify({ placementKey, attemptPending: true, lines: [null] }))
    const requests: string[] = []
    ;(globalThis as any).fetch = async (url: string) => {
      requests.push(url)
      if (url === `/api/checkout/attempts/${placementKey}`)
        return Response.json({ data: { state: 'payment_intent_created', receipt: { orderId: 12, trackingToken: 'recovered', currency: 'eur' } } })
      return new Response(null, { status: 503 })
    }

    await cart.load()
    expect(requests[0]).toBe(`/api/checkout/attempts/${placementKey}`)
    expect(requests).not.toContain('/api/orders')
    expect(page.placed()).toMatchObject({ orderId: 12, trackingToken: 'recovered', currency: 'eur' })
    expect(page.cartOpen()).toBe(true)
    expect(storedCart()).toBeNull()
  })

  test('a missing receipt restores the scheduled delivery without storing the address or quoting pickup', async () => {
    const slot = '2027-02-02T19:00:00.000Z'
    const address = { id: 5, line: '10 Sample Avenue', city: 'Santa Monica', postalCode: '90401', latitude: 34.0245, longitude: -118.4912, verifiedMarket: 'la' }
    const menu = { ...MENU, business: { ...MENU.business, market: 'la' } }
    const quotes: Array<{ fulfilment: string, scheduledFor: string }> = []
    const placements: Array<{ placementKey: string, fulfilment: string, scheduledFor: string }> = []
    const lookups: string[] = []
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.includes('/menu?'))
        return Response.json({ data: menu })
      if (url.endsWith('/order-times'))
        return Response.json({ data: { state: 'open', timeZone: 'America/Los_Angeles', days: [{ date: '2027-02-02', slots: [slot] }] } })
      if (url.startsWith('/api/checkout/attempts/')) {
        lookups.push(url)
        return Response.json({}, { status: 404 })
      }
      if (url === '/api/orders/quote') {
        quotes.push(JSON.parse(String(init?.body)))
        return Response.json({ data: { totalCents: 600 } })
      }
      if (url === '/api/orders') {
        placements.push(JSON.parse(String(init?.body)))
        throw new Error('Connection lost')
      }
      return Response.json({ data: [] })
    }

    const first = build()
    await first.cart.load()
    first.cart.addOne(PLAIN.id)
    first.cart.setFulfilment('delivery')
    first.cart.chooseAddress(address)
    first.cart.setOrderTime(slot)
    await Bun.sleep(0)
    await first.cart.placeOrder()
    expect(placements).toHaveLength(1)
    const { placementKey } = placements[0]!
    expect(placements[0]).toMatchObject({ fulfilment: 'delivery', scheduledFor: slot })
    expect(storedCart().attemptPending).toBe(true)
    expect(storage.getItem(CART_KEY)).not.toContain(address.line)

    quotes.length = 0
    const next = build()
    await next.cart.load()
    await Bun.sleep(0)
    expect(lookups).toEqual([`/api/checkout/attempts/${placementKey}`])
    expect(next.page.checkout()).toMatchObject({ fulfilment: 'delivery', scheduledFor: slot, address: null, attemptPending: false })
    expect(storedCart()).toMatchObject({ placementKey, scheduledFor: slot, fulfilment: 'delivery' })
    expect(quotes).toEqual([])
    expect(placements).toHaveLength(1)
    next.cart.chooseAddress(address)
    await Bun.sleep(0)
    expect(quotes).toMatchObject([{ fulfilment: 'delivery', scheduledFor: slot }])
  })

  test('a missing schedule keeps the selected slot until order times can be checked', async () => {
    const { cart, page } = build()
    const scheduledFor = '2027-02-02T19:00:00.000Z'
    storage.setItem(CART_KEY, JSON.stringify({ savedAt: Date.now(), scheduledFor, lines: [{ productId: PLAIN.id, quantity: 1 }] }))
    let available = false
    const quotes: Array<{ scheduledFor: string | null }> = []
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/order-times'))
        return Response.json({ data: available ? { state: 'open', timeZone: 'America/Los_Angeles', days: [{ date: '2027-02-02', slots: [scheduledFor] }] } : null })
      quotes.push(JSON.parse(String(init?.body)))
      return Response.json({ data: { totalCents: 600 } })
    }

    cart.restoreCart()
    await Bun.sleep(0)
    expect(page.checkout()).toMatchObject({ scheduledFor, timingFailed: true })
    expect(quotes).toEqual([])
    available = true
    await cart.reloadCheckoutTimes()
    expect(quotes).toMatchObject([{ scheduledFor }])
    expect(page.checkout().timingFailed).toBe(false)
  })

  test('an expired schedule needs another time choice before a recovered checkout can be quoted', async () => {
    const { cart, page } = build()
    const placementKey = crypto.randomUUID()
    storage.setItem(CART_KEY, JSON.stringify({
      placementKey,
      attemptPending: true,
      savedAt: Date.now(),
      fulfilment: 'pickup',
      scheduledFor: '2027-02-02T19:00:00.000Z',
      lines: [{ productId: PLAIN.id, quantity: 1 }],
    }))
    const quotes: Array<{ scheduledFor: string | null }> = []
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.includes('/menu?'))
        return Response.json({ data: MENU })
      if (url.endsWith('/order-times'))
        return Response.json({ data: { state: 'open', timeZone: 'America/Los_Angeles', days: [] } })
      if (url === `/api/checkout/attempts/${placementKey}`)
        return Response.json({}, { status: 404 })
      if (url === '/api/orders/quote') {
        quotes.push(JSON.parse(String(init?.body)))
        return Response.json({ data: { totalCents: 600 } })
      }
      return Response.json({ data: [] })
    }

    await cart.load()
    await Bun.sleep(0)
    expect(quotes).toEqual([])
    expect(page.quote()).toBeNull()
    expect(page.checkout().timeError).toBe('That order time is unavailable. Choose another time.')
    expect(cart.timeCards().some(card => card.selected)).toBe(false)
    cart.chooseTime('standard')
    await Bun.sleep(0)
    expect(quotes).toMatchObject([{ scheduledFor: null }])
    expect(page.checkout().timeError).toBe('')
    expect(storedCart().placementKey).toBe(placementKey)
  })

  test('retains the draft key when a reload finds no committed receipt yet', async () => {
    const placementKey = crypto.randomUUID()
    const { cart, page } = build()
    storage.setItem(CART_KEY, JSON.stringify({ placementKey, attemptPending: true, savedAt: Date.now(), lines: [{ productId: PLAIN.id, quantity: 1 }] }))
    const placements: string[] = []
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url === '/api/businesses/nonna-pia/menu?locale=en')
        return Response.json({ data: MENU })
      if (url === `/api/checkout/attempts/${placementKey}`)
        return Response.json({}, { status: 404 })
      if (url.endsWith('/order-times'))
        return Response.json({ data: null })
      if (url === '/api/orders/quote')
        return Response.json({ data: { totalCents: 600 } })
      if (url === '/api/orders') {
        placements.push(JSON.parse(String(init?.body)).placementKey)
        return Response.json({ data: { orderId: 18, trackingToken: 'original-placement' } })
      }
      return Response.json({ data: [] })
    }

    await cart.load()
    await Bun.sleep(0)
    expect(page.checkout().attemptPending).toBe(false)
    expect(storedCart().placementKey).toBe(placementKey)
    expect(placements).toEqual([])
    await cart.placeOrder()
    expect(placements).toEqual([placementKey])
    expect(page.placed()).toMatchObject({ orderId: 18 })
  })

  test('a reload asks the attempt: still being written stays pending, refused reopens checkout with the reason', async () => {
    const placementKey = crypto.randomUUID()
    const { cart, page } = build()
    storage.setItem(CART_KEY, JSON.stringify({ placementKey, attemptPending: true, savedAt: Date.now(), lines: [{ productId: PLAIN.id, quantity: 1 }] }))
    let attempt: Record<string, unknown> = { state: 'created', receipt: null, failure: null }
    const requests: string[] = []
    ;(globalThis as any).fetch = async (url: string) => {
      requests.push(url)
      if (url.split('?')[0]!.endsWith('/menu'))
        return Response.json({ data: MENU })
      if (url === `/api/checkout/attempts/${placementKey}`)
        return Response.json({ data: attempt })
      if (url === '/api/orders/quote')
        return Response.json({ data: { totalCents: 600 } })
      return Response.json({ data: url.endsWith('/order-times') ? null : [] })
    }

    await cart.load()
    expect(page.checkout().attemptPending).toBe(true)
    expect(page.cartError()).toContain('not confirmed your order yet')
    expect(storedCart()).toMatchObject({ placementKey, attemptPending: true })

    attempt = { state: 'failed', receipt: null, failure: { code: 'kitchen_paused', message: 'The kitchen paused orders.' } }
    await cart.placeOrder()
    expect(page.checkout().attemptPending).toBe(false)
    expect(page.flow().step).toBe('checkout')
    expect(page.cartError()).toBe('The kitchen paused orders.')
    expect(page.placed()).toBeNull()
    expect(cart.qtyOf(PLAIN.id)).toBe(1)
    expect(requests).not.toContain('/api/orders')
  })

  test('a browser that refuses storage still takes orders', () => {
    const { page, cart } = build()

    ;(globalThis as any).localStorage = {
      getItem: () => { throw new Error('denied') },
      setItem: () => { throw new Error('denied') },
      removeItem: () => { throw new Error('denied') },
    }

    cart.addOne(PLAIN.id)
    cart.restoreCart()

    expect(page.cart().length).toBe(1)
  })
})


test('a cart that goes out of service keeps its basket and requires a new quote for the chosen time', async () => {
  const { page, cart } = build()
  const slot = '2026-12-02T18:00:00.000Z'
  const date = '2026-12-02'
  let closed = false
  const requests: Array<{ url: string, scheduledFor: string | null }> = []
  ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/order-times')) {
      return Response.json({ data: { state: closed ? 'closed' : 'open', timeZone: 'America/Los_Angeles', days: [{ date, slots: [slot] }] } })
    }
    const { scheduledFor } = JSON.parse(String(init?.body))
    requests.push({ url, scheduledFor })
    if (url === '/api/orders') {
      closed = true
      return Response.json({ code: 'order_closed', message: 'Closed for immediate orders.' }, { status: 422 })
    }
    return Response.json({ data: { totalCents: 600 } })
  }

  cart.addOne(PLAIN.id)
  cart.openCart()
  await Bun.sleep(0)
  expect(page.quote()).toMatchObject({ totalCents: 600 })

  await cart.placeOrder()
  await Bun.sleep(0)
  expect(page.quote()).toBe(null)
  expect(page.cart()).toHaveLength(1)
  expect(page.checkout()).toMatchObject({ orderDay: date, scheduledFor: '', timeError: 'Closed for immediate orders.' })
  expect(requests).toEqual([
    { url: '/api/orders/quote', scheduledFor: null },
    { url: '/api/orders', scheduledFor: null },
  ])

  cart.setOrderTime(slot)
  await Bun.sleep(0)
  expect(requests.at(-1)).toEqual({ url: '/api/orders/quote', scheduledFor: slot })
  expect(page.quote()).toMatchObject({ totalCents: 600 })
  expect(page.checkout().timeError).toBe('')
})

/*
 * The checkout, in steps.
 *
 * The basket, what goes with it, the checkout, a tip, and a last look. Each
 * step asks for one thing, and the order is only sent from the last.
 */
describe('walking the checkout', () => {
  const SIDE = { id: 4, name: 'Olives', priceCents: 300, photo: '', photoBlur: '', allergens: [], groups: [], popular: false }
  const DRINK = { id: 5, name: 'Lemonade', priceCents: 400, photo: '', photoBlur: '', allergens: [], groups: [], popular: true }
  const TIMES = {
    state: 'open',
    timeZone: 'America/Los_Angeles',
    days: [
      { date: '2026-11-29', slots: ['2026-11-29T19:30:00.000Z', '2026-11-29T19:45:00.000Z', '2026-11-29T20:00:00.000Z'] },
      { date: '2026-11-30', slots: ['2026-11-30T19:00:00.000Z'] },
    ],
  }

  function shop(quote: Record<string, unknown> = { subtotalCents: 2000, totalCents: 2600, tipCents: 0, deliveryFeeCents: 0 }) {
    const built = build()
    const sent: Array<{ url: string, body: any }> = []
    built.page.menu.set({ business: { ...MENU.business, prepTimeMinutes: 20 }, sections: [{ name: 'Menu', items: [PLAIN, SIZED, TOPPED, SIDE, DRINK] }] })
    ;(globalThis as any).fetch = async (url: string, request?: RequestInit) => {
      if (url.endsWith('/order-times'))
        return Response.json({ data: TIMES })
      if (url.includes('/menu'))
        return Response.json({ data: built.page.menu() })
      const body = request?.body ? JSON.parse(String(request.body)) : null
      sent.push({ url, body })
      if (url === '/api/orders/quote')
        return Response.json({ data: { ...quote, tipCents: body.tipCents } })
      return Response.json({ data: { orderId: 9, trackingToken: 'receipt-9' } }, { status: 201 })
    }

    return { ...built, sent }
  }

  async function settle() {
    for (let turn = 0; turn < 6; turn++)
      await Bun.sleep(0)
  }

  /**
   * Do `act`, then let ten minutes pass on a fake clock: every timer it set,
   * however long, has fired. Proves nothing runs on its own, without waiting.
   */
  async function aLongWhileAfter(act: () => void) {
    jest.useFakeTimers()
    try {
      act()
      jest.advanceTimersByTime(10 * 60_000)
    }
    finally {
      jest.useRealTimers()
    }
    await settle()
  }

  test('offers what goes with the basket once, the best sellers first, and never what is already in it', async () => {
    const { page, cart } = shop()

    cart.startCheckout()
    expect(page.flow().step).toBe('cart')

    cart.addOne(PLAIN.id)
    cart.openCart()
    cart.startCheckout()

    expect(page.flow().step).toBe('addons')
    expect(cart.addonItems().map((item: any) => item.name)).toEqual(['Lemonade', 'Olives', 'Margherita', 'Cacio e Pepe'])
    expect(cart.addonsTaken()).toBe(false)

    cart.addOne(DRINK.id)
    // The list was fixed when the step opened: a row taken stays where the thumb left it.
    expect(cart.addonItems().map((item: any) => item.name)).toEqual(['Lemonade', 'Olives', 'Margherita', 'Cacio e Pepe'])
    expect(cart.addonsTaken()).toBe(true)

    cart.goToStep('checkout')
    cart.backStep()
    expect(page.flow().step).toBe('cart')
    cart.startCheckout()
    expect(page.flow().step).toBe('checkout')
  })

  test('adds the basket up for the step before there is a quote', () => {
    const { cart } = shop()

    cart.addOne(PLAIN.id)
    cart.addOne(PLAIN.id)
    cart.openItem(SIZED.id)
    cart.toggleChoice(SIZED.groups[0], 101)
    cart.addConfigured()

    expect(cart.cartSubtotal()).toBe('$36.00')
  })

  test('a pickup goes from the checkout to the last look, and waits there until the buyer confirms', async () => {
    const { page, cart, sent } = shop()

    cart.addOne(PLAIN.id)
    cart.openCart()
    await settle()
    // No time limit (WCAG 2.2.1): however long the buyer reads, nothing is sent.
    await aLongWhileAfter(() => {
      cart.goToStep('checkout')
      cart.continueCheckout()
      expect(page.flow().step).toBe('review')
    })
    expect(page.flow().step).toBe('review')
    expect(sent.some(request => request.url === '/api/orders')).toBe(false)

    cart.confirmReview()
    await settle()

    expect(sent.filter(request => request.url === '/api/orders').length).toBe(1)
    expect(page.placed()).toMatchObject({ orderId: 9 })
    expect(page.flow().step).toBe('cart')
  })

  test('going back from the last look sends nothing', async () => {
    const { page, cart, sent } = shop()

    cart.addOne(PLAIN.id)
    cart.openCart()
    await settle()
    await aLongWhileAfter(() => {
      cart.goToStep('checkout')
      cart.continueCheckout()
      cart.cancelReview()
    })

    expect(page.flow().step).toBe('checkout')
    expect(sent.some(request => request.url === '/api/orders')).toBe(false)
    expect(page.placed()).toBe(null)
  })

  test('closing the drawer on the last look sends nothing and reopens on the checkout', async () => {
    const { page, cart, sent } = shop()

    cart.addOne(PLAIN.id)
    cart.openCart()
    await settle()
    await aLongWhileAfter(() => {
      cart.goToStep('checkout')
      cart.continueCheckout()
      cart.closeCart()
    })

    expect(page.flow().step).toBe('checkout')
    expect(sent.some(request => request.url === '/api/orders')).toBe(false)
  })

  test('a delivery is asked for a tip, as a share of the food or an amount typed', async () => {
    const { page, cart, sent } = shop({ subtotalCents: 2825, totalCents: 3892, deliveryFeeCents: 548, distanceFeeCents: 249, priorityFeeCents: 0 })

    page.checkout.set({ ...page.checkout(), fulfilment: 'delivery', address: { id: 5 } })
    cart.addOne(PLAIN.id)
    cart.openCart()
    await settle()
    cart.goToStep('checkout')
    cart.continueCheckout()

    expect(page.flow().step).toBe('tip')
    expect(cart.tipPresets().map((option: any) => [option.label, option.amount])).toEqual([['10%', '$2.83'], ['15%', '$4.24'], ['20%', '$5.65'], ['25%', '$7.06']])
    expect(cart.baseDeliveryCents()).toBe(299)

    cart.setTipPercent(20)
    await settle()
    expect(page.checkout()).toMatchObject({ tipCents: 565, tipPercent: 20 })
    expect(cart.tipPresets()[2].selected).toBe(true)
    expect(cart.customTip()).toBe(false)

    // Pressing the chosen share again takes it off.
    cart.setTipPercent(20)
    expect(page.checkout().tipCents).toBe(0)

    cart.openSheet('tip')
    cart.setDraft('draft', 'five')
    cart.saveSheet()
    expect(page.flow()).toMatchObject({ sheet: 'tip', draftError: 'Enter an amount, like 5 or 4.50.' })

    cart.setDraft('draft', '5')
    cart.saveSheet()
    await settle()
    expect(page.flow().sheet).toBe('')
    expect(page.checkout()).toMatchObject({ tipCents: 500, tipPercent: 0 })
    expect(cart.customTip()).toBe(true)
    expect(sent.at(-1)).toMatchObject({ url: '/api/orders/quote', body: { tipCents: 500 } })
  })

  test('a tip is the courier\'s, so a pickup carries none', async () => {
    const { page, cart, sent } = shop()

    page.checkout.set({ ...page.checkout(), fulfilment: 'delivery', address: { id: 5 } })
    cart.addOne(PLAIN.id)
    cart.setTip(400)
    cart.setFulfilment('pickup')
    await settle()

    expect(page.checkout()).toMatchObject({ tipCents: 0, tipPercent: 0, speed: 'standard' })
    expect(sent.at(-1)!.body).toMatchObject({ fulfilment: 'pickup', tipCents: 0 })
    expect(sent.at(-1)!.body.dropoffOption).toBeUndefined()
  })

  test.each([false, true])('the selected delivery policy and a cleared gift phone reach quote and placement (zero tip %s)', async (zeroTipWhenMatched) => {
    const { page, cart, sent } = shop()
    page.menu.set({ ...page.menu(), passConfig: { autonomousDeliveryEnabled: true, zeroTipWhenMatched } })
    page.checkout.set({ ...page.checkout(), fulfilment: 'delivery', address: { id: 5 }, phone: '5550123' })
    cart.addOne(PLAIN.id)
    cart.openSheet('gift')
    cart.setDraft('draftPhone', '')
    cart.saveSheet()
    cart.toggleAutonomousDelivery()
    cart.setTip(400)
    await settle()
    const fields = { autonomousDelivery: true, contactPhone: '', tipCents: zeroTipWhenMatched ? 0 : 400 }
    expect(sent.at(-1)).toMatchObject({ url: '/api/orders/quote', body: fields })
    expect(page.checkout().tipCents).toBe(fields.tipCents)
    await cart.placeOrder()
    expect(sent.at(-1)).toMatchObject({ url: '/api/orders', body: fields })
  })

  test('what the courier is told travels with the quote and the order', async () => {
    const { page, cart, sent } = shop()

    page.checkout.set({ ...page.checkout(), fulfilment: 'delivery', address: { id: 5 } })
    cart.addOne(PLAIN.id)
    cart.openCart()
    await settle()

    cart.openSheet('instructions')
    cart.setDraft('draftOption', 'hand')
    cart.setDraft('draft', '  Back house, gate code 2450  ')
    cart.setDraft('draftPhone', '+1 310 555 0142')
    cart.saveSheet()
    cart.openSheet('note')
    cart.setDraft('draft', 'Extra napkins')
    cart.saveSheet()
    cart.openSheet('gift')
    cart.setDraft('draft', 'Happy birthday')
    // A gift's recipient is who the courier asks for, and their number is the one called.
    cart.setDraft('draftGiftTo', ' Sam ')
    expect(page.flow().draftPhone).toBe('+1 310 555 0142')
    cart.saveSheet()
    cart.chooseTime('priority')
    await settle()

    expect(cart.dropoffLabel(page.checkout().dropoffOption)).toBe('Hand it to me')
    expect(sent.at(-1)!.body).toMatchObject({
      fulfilment: 'delivery', notes: 'Extra napkins', giftMessage: 'Happy birthday', giftRecipient: 'Sam',
      dropoffOption: 'hand', deliveryInstructions: 'Back house, gate code 2450', contactPhone: '+1 310 555 0142', deliverySpeed: 'priority',
    })
  })

  test('a time is chosen as a day and a half-hour window, and a scheduled order is not a priority one', async () => {
    const { page, cart, sent } = shop()

    page.checkout.set({ ...page.checkout(), fulfilment: 'delivery', address: { id: 5 }, speed: 'priority' })
    cart.addOne(PLAIN.id)
    cart.openCart()
    await settle()

    expect(cart.timeCards().map((card: any) => [card.kind, card.detail, card.selected])).toEqual([
      ['priority', 'Priority', true], ['standard', 'Standard', false], ['schedule', 'Earliest: 11:30 AM', false],
    ])
    expect(cart.timeCards()[0].fee).toBe('+$2.99')

    cart.chooseTime('schedule')
    expect(page.flow()).toMatchObject({ sheet: 'schedule', draftDay: '2026-11-29', draftSlot: '2026-11-29T19:30:00.000Z' })
    expect(cart.scheduleDays().length).toBe(2)
    expect(cart.scheduleWindows().map((slot: any) => slot.label)).toEqual(['11:30 AM-12:00 PM', '11:45 AM-12:15 PM', '12:00-12:30 PM'])

    cart.pickScheduleDay('2026-11-30')
    expect(cart.scheduleWindows().map((slot: any) => slot.label)).toEqual(['11:00-11:30 AM'])
    cart.saveSheet()
    await settle()

    expect(page.checkout()).toMatchObject({ orderDay: '2026-11-30', scheduledFor: '2026-11-30T19:00:00.000Z', speed: 'standard' })
    expect(cart.timeCards().find((card: any) => card.kind === 'schedule').selected).toBe(true)
    expect(sent.at(-1)!.body).toMatchObject({ scheduledFor: '2026-11-30T19:00:00.000Z', deliverySpeed: 'standard' })

    cart.chooseTime('standard')
    await settle()
    expect(page.checkout()).toMatchObject({ orderDay: '', scheduledFor: '', speed: 'standard' })
  })

  test('a promo code is the server\'s to judge: applied with the quote, and taken off with the reason when it is refused', async () => {
    const { page, cart, sent } = shop()
    let refuse = false
    const quoting = globalThis.fetch
    ;(globalThis as any).fetch = async (url: string, request?: RequestInit) => {
      const body = request?.body ? JSON.parse(String(request.body)) : null
      if (url === '/api/orders/quote' && refuse && body.promoCode) {
        sent.push({ url, body })
        return Response.json({ code: 'promo_invalid', message: 'That code does not work at this restaurant.' }, { status: 422 })
      }
      return quoting(url, request)
    }

    cart.addOne(PLAIN.id)
    cart.openCart()
    await settle()
    cart.openSheet('promo')
    cart.setDraft('draft', ' nonna 10! ')
    cart.saveSheet()
    await settle()

    expect(page.checkout().promo).toBe('NONNA10')
    expect(sent.at(-1)!.body).toMatchObject({ promoCode: 'NONNA10' })

    refuse = true
    cart.toggleStoreTip()
    await settle()

    expect(page.checkout()).toMatchObject({ promo: '', promoError: 'That code does not work at this restaurant.', storeTip: true })
    // Quoted again without the code, so the total on screen is one that would be charged.
    expect(sent.at(-1)!.body).toMatchObject({ promoCode: '', storeTipCents: 200 })
    expect(page.quote()).not.toBe(null)
    expect(cart.storeTipLabel()).toBe('Give $2.00 to the kitchen')
  })

  test('keeps delivery photos private and ready for retry until the entire receipt arrives', async () => {
    const page = { ...shop().page, doorPhotos: signal([]) }
    const cart = cartHandlers(page)
    const uploads: string[] = []
    const keys: string[] = []
    const receipts = [
      { trackingToken: 'incomplete' },
      { orderId: 7 },
      { orderId: 7, trackingToken: '  ' },
      { orderId: 7, trackingToken: 'confirmed' },
    ]
    ;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/checkout/attempts/'))
        return new Response(null, { status: 404 })
      if (url === '/api/orders') {
        keys.push(JSON.parse(String(init?.body)).placementKey)
        return Response.json({ data: { ...receipts.shift(), fulfilment: 'delivery' } })
      }
      if (url.endsWith('/photos')) {
        uploads.push(url)
        return Response.json({ data: { id: 'p1', url: '/x', kind: 'instruction' } }, { status: 201 })
      }
      return Response.json({ data: url.endsWith('/quote') ? { totalCents: 600 } : null })
    }
    page.menu.set({ ...page.menu(), business: { ...page.menu().business, market: 'la' } })
    page.checkout.set({ ...page.checkout(), fulfilment: 'delivery' })
    cart.addOne(PLAIN.id)
    cart.chooseAddress({ id: 5, line: '10 Sample Avenue', city: 'Santa Monica', postalCode: '90401', latitude: 34.0245, longitude: -118.4912, verifiedMarket: 'la' })
    cart.openCart()
    cart.addDoorPhotos({ target: { files: [new Blob(['door'], { type: 'image/jpeg' })], value: '' } })
    const photo = page.doorPhotos()[0]
    await settle()

    for (let attempt = 0; attempt < 3; attempt++) {
      await cart.placeOrder()
      expect(uploads).toEqual([])
      expect(page.doorPhotos()).toEqual([photo])
      expect(page.placed()).toBeNull()
      expect(page.checkout().attemptPending).toBe(true)
    }

    await cart.placeOrder()
    expect(keys[0]).toBeTruthy()
    await settle()
    expect(keys).toEqual(Array(4).fill(keys[0]))
    expect(uploads).toEqual(['/api/orders/track/confirmed/photos'])
    expect(page.doorPhotos()).toEqual([])
    expect(page.placed()).toMatchObject({ orderId: 7, trackingToken: 'confirmed' })
  })

  test('leaving the page lets go of the door photos it held, and a page without any leaves cleanly', () => {
    // Was: dispose read a field the photos do not have, so their object URLs
    // were never revoked, and on a page with no door photos it threw.
    expect(() => cartHandlers(shop().page).dispose()).not.toThrow()

    const page = { ...shop().page, doorPhotos: signal<DoorPhoto[]>([]) }
    const cart = cartHandlers(page)
    cart.addDoorPhotos({ target: { files: [new Blob(['door'], { type: 'image/jpeg' }), new Blob(['gate'], { type: 'image/jpeg' })], value: '' } })
    const sources = (page.doorPhotos() as DoorPhoto[]).map(photo => photo.src)
    expect(sources).toHaveLength(2)
    const revoke = spyOn(URL, 'revokeObjectURL')
    try {
      cart.dispose()
      expect(revoke.mock.calls.map(([url]) => url)).toEqual(sources)
    }
    finally {
      revoke.mockRestore()
    }
  })

  test('photographs of the door wait for the order, go with it, and are counted when they do not', async () => {
    const { page, cart, sent } = shop()
    const home = { id: 5, line: '10 Sample Avenue', city: 'Santa Monica', postalCode: '90401', latitude: 34.0245, longitude: -118.4912, verifiedMarket: 'la' }
    const uploads: Array<{ url: string, kind: unknown }> = []
    let refuse = 0
    const answering = globalThis.fetch
    ;(globalThis as any).fetch = async (url: string, request?: RequestInit) => {
      if (url.endsWith('/photos')) {
        uploads.push({ url, kind: (request!.body as FormData).get('kind') })
        return refuse-- > 0
          ? Response.json({ message: 'Too large.' }, { status: 422 })
          : Response.json({ data: { id: `p${uploads.length}`, url: '/x', kind: 'instruction' } }, { status: 201 })
      }
      return answering(url, request)
    }
    const urls = { made: 0, revoked: 0 }
    const { createObjectURL, revokeObjectURL } = URL
    URL.createObjectURL = () => `blob:door-${++urls.made}`
    URL.revokeObjectURL = () => { urls.revoked += 1 }

    try {
      page.doorPhotos = signal<any[]>([])
      const handlers = cartHandlers(page)
      const picture = () => new Blob(['door'], { type: 'image/jpeg' })

      page.menu.set({ ...page.menu(), business: { ...page.menu().business, market: 'la' } })
      page.checkout.set({ ...page.checkout(), fulfilment: 'delivery' })
      handlers.addOne(PLAIN.id)
      handlers.chooseAddress(home)
      handlers.openCart()
      await settle()

      // Six picked, four kept: an order holds no more of one kind.
      const input = { target: { files: [picture(), picture(), picture(), picture(), picture(), picture()], value: 'C:\\fakepath\\door.jpg' } }
      handlers.addDoorPhotos(input)
      expect(page.doorPhotos().length).toBe(4)
      expect(input.target.value).toBe('')
      expect(handlers.doorPhotosLabel()).toBe('4 photos for the courier')

      handlers.removeDoorPhoto(page.doorPhotos()[0].id)
      handlers.removeDoorPhoto(page.doorPhotos()[0].id)
      expect(page.doorPhotos().length).toBe(2)
      expect(urls.revoked).toBe(2)
      handlers.removeDoorPhoto(page.doorPhotos()[0].id)
      expect(handlers.doorPhotosLabel()).toBe('1 photo for the courier')
      handlers.addDoorPhotos({ target: { files: [picture()], value: '' } })

      // Nothing is sent before there is an order to send it to.
      expect(uploads).toEqual([])

      refuse = 1
      await handlers.placeOrder()
      expect(page.placed()).toMatchObject({ orderId: 9, photosSending: true })
      await settle()

      expect(sent.at(-1)!.url).toBe('/api/orders')
      expect(uploads).toEqual([
        { url: '/api/orders/track/receipt-9/photos', kind: 'instruction' },
        { url: '/api/orders/track/receipt-9/photos', kind: 'instruction' },
      ])
      // The order stands, the receipt says one did not go, and nothing is kept for a next order.
      expect(page.placed()).toMatchObject({ orderId: 9, photosUnsent: 1, photosSending: false })
      await handlers.retryDoorPhotos()
      expect(page.placed()).toMatchObject({ orderId: 9, photosUnsent: 0, photosSending: false })
      expect(uploads).toHaveLength(3)
      expect(sent.filter(entry => entry.url === '/api/orders')).toHaveLength(1)
      expect(page.doorPhotos()).toEqual([])
      expect(urls.revoked).toBe(urls.made)
    }
    finally {
      URL.createObjectURL = createObjectURL
      URL.revokeObjectURL = revokeObjectURL
      delete (page as any).doorPhotos
    }

    // A page with no door photos places an order exactly as before.
    expect(cart.doorPhotosLabel()).toBe('0 photos for the courier')
  })

  test('pins are placed in the editor, sent with the address they belong to, and dropped when it changes', async () => {
    const { page, cart, sent } = shop()
    const home = { id: 5, line: '10 Sample Avenue', city: 'Santa Monica', postalCode: '90401', latitude: 34.0245, longitude: -118.4912, verifiedMarket: 'la' }

    page.menu.set({ ...page.menu(), business: { ...page.menu().business, market: 'la' } })
    page.checkout.set({ ...page.checkout(), fulfilment: 'delivery' })
    cart.addOne(PLAIN.id)
    cart.chooseAddress(home)
    cart.openCart()
    await settle()

    expect(cart.addressPoint()).toEqual({ latitude: 34.0245, longitude: -118.4912 })
    expect(cart.pinPoint('dropoff')).toEqual({ latitude: 34.0245, longitude: -118.4912 })
    expect(sent.at(-1)!.body.pins).toBeUndefined()

    cart.openPins()
    expect(page.flow()).toMatchObject({ sheet: 'pins', pinKind: 'dropoff' })
    // The editor's pin is the middle of its map: the page hands the centre in.
    cart.choosePinKind('parking', { latitude: 34.0247, longitude: -118.4913 })
    expect(cart.draftPinPoint('dropoff')).toEqual({ latitude: 34.0247, longitude: -118.4913 })
    expect(cart.pinHelp()).toBe('Move the pin to where the courier can park or stop.')
    cart.savePins({ latitude: 34.0249, longitude: -118.4909 })
    cart.setFulfilment('delivery')
    await settle()

    expect(page.flow().sheet).toBe('')
    expect(sent.at(-1)!.body.pins).toEqual({ dropoff: { latitude: 34.0247, longitude: -118.4913 }, parking: { latitude: 34.0249, longitude: -118.4909 } })

    cart.chooseAddress({ ...home, id: 6, line: '22 Other Road' })
    await settle()
    expect(page.checkout().pins).toEqual({ dropoff: null, entrance: null, parking: null })
    expect(sent.at(-1)!.body.pins).toBeUndefined()
  })

  test('how to pay is chosen before the order and travels with it', async () => {
    const { page, cart, sent } = shop()

    cart.addOne(PLAIN.id)
    cart.openCart()
    await settle()
    expect(cart.paymentLabel()).toBe('Credit or debit card')
    expect(sent.at(-1)!.body.paymentPreference).toBe('card')

    cart.openSheet('payment')
    cart.setPayment('wallet')
    cart.setFulfilment('pickup')
    await settle()

    expect(page.flow().sheet).toBe('')
    expect(cart.paymentChoices().map((choice: any) => choice.value)).toEqual(['wallet', 'card'])
    expect(sent.at(-1)!.body.paymentPreference).toBe('wallet')
  })

  test('says how many things are in it', () => {
    const { cart } = shop()

    expect(cart.itemsLabel(1)).toBe('1 item')
    expect(cart.itemsLabel(4)).toBe('4 items')
  })
})

describe('a side opened from the dish being set up', () => {
  test('does not lose that dish: adding or closing the side goes back to it', () => {
    const { cart, page } = build()
    cart.openItem(3)
    cart.toggleChoice(TOPPED.groups[0], 200)
    cart.setConfigQuantity(2)

    // Needs a choice of its own, so it takes the drawer.
    page.menu.set({ ...MENU, sections: [{ name: 'Pasta', items: [PLAIN, { ...SIZED, groups: [{ ...SIZED.groups[0]!, options: SIZED.groups[0]!.options.map(option => ({ ...option, isDefault: false })) }] }, TOPPED] }] })
    cart.quickAddCrossSell(2)
    expect(page.config().item.id).toBe(2)
    cart.closeItem()
    expect(page.config()).toMatchObject({ item: { id: 3 }, quantity: 2, choices: { 20: [200] } })

    cart.quickAddCrossSell(2)
    cart.toggleChoice(SIZED.groups[0], 101)
    cart.addConfigured()
    expect(page.cart().map((line: any) => line.productId)).toEqual([2])
    expect(page.config()).toMatchObject({ item: { id: 3 }, quantity: 2 })

    cart.addConfigured()
    expect(page.config()).toBeNull()
    // Opened by hand, a dish has nothing to go back to.
    cart.openItem(2)
    cart.closeItem()
    expect(page.config()).toBeNull()
  })
})

describe('the way to get it, the tip and the total', () => {
  const answering = (business: Record<string, unknown>) => {
    ;(globalThis as any).fetch = async (url: string) => String(url).includes('/menu')
      ? Response.json({ data: { ...MENU, business: { ...MENU.business, ...business } } })
      : Response.json({ data: null })
  }

  test('keeps the choice the page shows, as far as the kitchen offers it', async () => {
    for (const [chosen, offers, expected] of [
      ['delivery', { offersDelivery: true, offersPickup: true }, 'delivery'],
      ['pickup', { offersDelivery: true, offersPickup: true }, 'pickup'],
      ['delivery', { offersDelivery: false, offersPickup: true }, 'pickup'],
      ['pickup', { offersDelivery: true, offersPickup: false }, 'delivery'],
    ] as const) {
      const { cart, page } = build()
      page.checkout.set({ ...page.checkout(), fulfilment: chosen })
      answering(offers)
      expect(await cart.loadMenu()).toBe(true)
      expect(page.checkout().fulfilment).toBe(expected)
    }
  })

  test('a menu that cannot be read is reported, and read again', async () => {
    const { cart, page } = build()
    page.menu.set(null)
    ;(globalThis as any).fetch = async () => { throw new TypeError('offline') }
    expect(await cart.load()).toBe(false)
    ;(globalThis as any).fetch = async () => new Response('', { status: 503 })
    expect(await cart.load()).toBe(false)
    expect(page.menu()).toBeNull()
    answering({})
    expect(await cart.load()).toBe(true)
    expect(page.menu()).not.toBeNull()
    cart.dispose()
  })

  test('nobody is asked to tip a robot', () => {
    const { cart, page } = build()
    const ready = { ...page.checkout(), fulfilment: 'delivery', address: 'token', addressLine: 'Hidden Lane 7', phone: '+13105550123', orderTimes: { state: 'open', timeZone: 'UTC', days: [] } }
    page.cart.set([{ productId: 1, quantity: 1, modifierIds: [], labels: [], notes: '', rowKey: 'a' }])
    page.quote.set({ totalCents: 600 })
    page.checkout.set({ ...ready, autonomousDelivery: false })
    page.flow.set({ ...page.flow(), step: 'checkout' })
    cart.continueCheckout()
    expect(page.flow().step).toBe('tip')

    page.checkout.set({ ...ready, autonomousDelivery: true })
    page.flow.set({ ...page.flow(), step: 'checkout' })
    cart.continueCheckout()
    expect(page.flow().step).toBe('review')
    cart.cancelReview()
    expect(page.flow().step).toBe('checkout')
  })

  test('a total that could not be fetched is not an order that could not be placed', async () => {
    const { cart, page } = build()
    page.cart.set([{ productId: 1, quantity: 1, modifierIds: [], labels: [], notes: '', rowKey: 'a' }])
    const times = { state: 'open', timeZone: 'UTC', days: [] }
    ;(globalThis as any).fetch = async (url: string) => {
      if (String(url).includes('/quote'))
        throw new TypeError('offline')
      return Response.json({ data: times })
    }
    await cart.refreshQuote()
    expect(page.checkout().quoteFailed).toBe(true)
    expect(page.cartError()).toBe('')
    ;(globalThis as any).fetch = async (url: string) => Response.json({ data: String(url).includes('/quote') ? { totalCents: 600 } : times })
    await cart.refreshQuote()
    expect(page.checkout().quoteFailed).toBe(false)
    expect(page.quote()).toEqual({ totalCents: 600 })
  })

  test('a promo says its last day the way a reader writes it', () => {
    const { cart } = build()
    const line = cart.promoOffer({ code: 'X', type: 'percentage', value: 20, endsOn: '2026-12-31' } as any)
    expect(line).toContain('Dec 31, 2026')
    expect(line).not.toContain('2026-12-31')
  })
})
