import { toggledChoices } from '../../../app/Shared/commerce-extensions'
import type { ConfiguredLine } from '@stacksjs/commerce/modifiers'
import type { CheckoutPromo } from '../../../app/Actions/Merchant/promos'
import type { Menu, MenuGroup, MenuItem, MenuOption } from '../../../app/Actions/Order/menu'
import type { OrderTimes } from '../../../app/Actions/Order/order-times'
import type { CheckoutQuotePricing, PlacedOrder, PlaceOrderInput } from '../../../app/Actions/Order/place'
import { DEFAULT_PRIORITY_FEE_CENTS } from '@stacksjs/commerce/marketplace-pricing'
import { buildConfiguredLine as basketLine, configuredLineCents as basketLineCents, parseMoneyTextToCents as centsFrom, configuredSelectionCents as configuredCents, defaultModifierChoices as defaultChoices, firstUnansweredModifierGroup, indexCatalogItems as menuItems } from '@stacksjs/commerce/modifiers'
import { say } from '../../functions/i18n'
import { money } from '../../functions/session'

export const PRIORITY_FEE_CENTS: number = Number(DEFAULT_PRIORITY_FEE_CENTS)


export interface StoredBasket {
  savedAt: number
  lines: CartLine[]
  placementKey?: string
  attemptPending?: boolean
  fulfilment?: 'delivery' | 'pickup'
  scheduledFor?: string
  reorderUnavailable?: string[]
}

/** A page signal: read by calling it, replaced with `set`. */
export interface PageSignal<T> {
  (): T
  set: (value: T) => void
}

/** Where a checkout stands: the step, the open sheet and what is being typed into it. See `newFlow`. */
export type CheckoutFlow = ReturnType<typeof newFlow>

/** A line in the basket: a configured dish, and a key that tells two lines of the same dish apart. */
export type CartLine = ConfiguredLine & { rowKey: string }

/** The dish being configured in the drawer: how many, which options, and a note to the kitchen. */
export interface DishConfig {
  item: MenuItem
  quantity: number
  choices: Record<number, number[]>
  note: string
  /** Why the dish cannot be added yet, such as a required group left unanswered. Empty when it can. */
  error: string
}

/** An address the buyer can deliver to: one they saved, or one just confirmed for this order. */
export interface CheckoutAddress {
  id?: number
  label?: string
  line: string
  city: string
  postalCode: string
  latitude?: number | null
  longitude?: number | null
  /** The market the address was confirmed in, or null when it has not been confirmed. */
  verifiedMarket: string | null
  isDefault?: boolean
  notes?: string
  /** Signed proof the address was confirmed, which placement and saving both require. */
  confirmationToken?: string
}

/** Everything the buyer has chosen for the whole order, as the place page declares it. */
export interface CheckoutState {
  fulfilment: PlaceOrderInput['fulfilment']
  tipCents: number
  /** The percentage chosen, or 0 when the tip was typed as an amount. */
  tipPercent: number
  note: string
  gift: string
  giftTo: string
  dropoffOption: 'door' | 'hand'
  instructions: string
  phone: string
  speed: 'standard' | 'priority'
  promo: string
  promoError: string
  storeTip: boolean
  payment: 'card' | 'wallet'
  pins: Partial<Record<PinKind, PinPoint | null>>
  /** The confirmed address the order goes to. Null until one is confirmed. */
  address: CheckoutAddress | null
  addressLine: string
  addressCity?: string
  addressPostalCode?: string
  addressLabel: string
  addressError: string
  addressUnavailable?: boolean
  addressBusy?: boolean
  orderTimes: OrderTimes | null
  orderDay: string
  scheduledFor: string
  timeError: string
  timingLoading: boolean
  timingFailed: boolean
  menuTimingLoading: boolean
  menuTimingFailed: boolean
  attemptPending: boolean
  quoting: boolean
  placing: boolean
  walletCreditCents: number
  useLoyaltyReward: boolean
  autonomousDelivery: boolean
  /** The total could not be priced for want of an answer, which is not a refusal of the order. */
  quoteFailed?: boolean
}

/** What the receipt shows once an order is placed: the order, where its tab is, and how it is fulfilled. */
export type PlacedReceipt = Omit<PlacedOrder, 'ok'> & { tabUrl: string | null, photosUnsent?: number, photosSending?: boolean }

export interface CartSignals {
  slug: string
  /** The menu as the API gives it: modifier groups, allergens, defaults. Null until it loads. */
  menu: PageSignal<Menu | null>
  /** Chosen lines, in the order they were added. */
  cart: PageSignal<CartLine[]>
  cartOpen: PageSignal<boolean>
  /** The item being configured, or null. See `openItem`. */
  config: PageSignal<DishConfig | null>
  /** Fulfilment, tip, address and the note for the whole order. */
  checkout: PageSignal<CheckoutState>
  /** The buyer's saved addresses that can be delivered to from this place. */
  addresses: PageSignal<CheckoutAddress[]>
  /** The server's price for the basket as it stands, or null when there is none yet. */
  quote: PageSignal<CheckoutQuotePricing | null>
  /** The order just placed, or null. */
  placed: PageSignal<PlacedReceipt | null>
  cartError: PageSignal<string>
  /** Unavailable items reported when reopening a past order. */
  reorderUnavailable?: { set: (items: string[]) => void }
  /**
   * Where in the checkout the buyer is: the step, the open sheet and what is
   * being typed into it, and the seconds left on the review. See `newFlow`.
   */
  flow: PageSignal<CheckoutFlow>
  /**
   * Photographs of the door, chosen at checkout. They are sent
   * once there is an order to attach them to. A page with no checkout of its
   * own leaves this out.
   */
  doorPhotos?: PageSignal<DoorPhoto[]>
}

/** A photograph the buyer picked before the order exists: the file, and a way to show it. */
export interface DoorPhoto {
  id: string
  file: Blob
  src: string
}

/** As many as an order keeps of one kind (`PHOTOS_PER_KIND` on the server). */
export const MAX_DOOR_PHOTOS = 4

/**
 * Somewhere else the basket is kept, when it is not this browser's alone.
 *
 * The seam for a group order (see `group-order.ts`). A basket that is one
 * person's part of a group is written to the group, where the others can see
 * it, and the person who started the group checks out everybody's lines by
 * naming the group. Everything else about the basket stays as it is here.
 */
export interface BasketStore {
  /** Whether the basket is being kept elsewhere right now. */
  active: () => boolean
  frozen?: () => boolean
  /** Whether this person adds to somebody else's order, and so never checks out. */
  guest: () => boolean
  /** The server has yet to confirm a group change. */
  pending: () => boolean
  /** Keep these lines. Called wherever the basket would be written to storage. */
  save: (lines: CartLine[]) => void
  /** How many lines the whole order holds, for deciding whether there is anything to price. */
  size: () => number
  /** What the checkout request carries in place of this browser's own lines. */
  request: () => Record<string, unknown>
  /** The order was placed, or refused for a reason the store should look at. */
  settled: () => void
}

/** The steps of a checkout, in the order they are walked. */
export type CheckoutStep = 'cart' | 'addons' | 'checkout' | 'tip' | 'review'

/** A sheet that slides over the checkout to edit one thing. Empty when none is open. */
export type CheckoutSheet = '' | 'note' | 'gift' | 'instructions' | 'schedule' | 'tip' | 'promo' | 'pins' | 'payment'

/** The pins a buyer may place for the courier. */
export type PinKind = 'dropoff' | 'entrance' | 'parking'

export interface PinPoint { latitude: number, longitude: number }

/** The flow signal's starting value, declared by the page and by the tests alike. */
export function newFlow() {
  return {
    step: 'cart' as CheckoutStep,
    sheet: '' as CheckoutSheet,
    /** What a sheet's text field holds until it is saved. */
    draft: '',
    draftOption: 'door',
    draftPhone: '',
    /** Who a gift is for, while the gift sheet is open. */
    draftGiftTo: '',
    draftDay: '',
    draftSlot: '',
    draftError: '',
    /** Which pin the editor is moving, and where each has been put so far. */
    pinKind: 'dropoff' as PinKind,
    draftPins: { dropoff: null, entrance: null, parking: null } as Record<PinKind, PinPoint | null>,
    summaryOpen: false,
    /** The add-ons offered on the way to checkout, fixed when the step opens. */
    addonIds: [] as number[],
    addonsSeen: false,
    /** The codes the restaurant lists at checkout, fetched when the promo sheet first opens. */
    promos: [] as CheckoutPromo[],
  }
}

export const TIP_PERCENTS = [10, 15, 20, 25]

export const NO_PINS: Record<PinKind, PinPoint | null> = { dropoff: null, entrance: null, parking: null }

/** The tip for the kitchen that one tap adds. A fixed, small amount: it is a thank-you, not a second bill. */
export const STORE_TIP_CENTS = 200

/* ------------------------------------------------------------ a basket -- */

/*
 * The parts of a basket that need no page.
 *
 * A dish is chosen, configured and turned into a line the same way wherever
 * that happens: on the restaurant's page before an order exists, and on the
 * tracking page when something is added to one already placed
 * (see order-changes.ts). So the rules are here once, as functions of the menu
 * and the choices, and `cartHandlers` below is one of two callers.
 */

/** Pure basket, modifier selection, and line-total helpers delegated to `@stacksjs/commerce/modifiers`. */
export {
  basketLine,
  basketLineCents,
  centsFrom,
  configuredCents,
  defaultChoices,
  menuItems,
  toggledChoices,
}

export function unansweredGroup(item: Pick<MenuItem, 'groups'>, choices: Record<number, number[]>): MenuGroup | null {
  return firstUnansweredModifierGroup(item, choices)
}

/** The lines as the server takes them: what was chosen, and nothing about what it costs. */
export function requestLines(lines: ReadonlyArray<Pick<ConfiguredLine, 'productId' | 'quantity' | 'modifierIds' | 'notes'>>): Array<Record<string, unknown>> {
  return lines.map(line => ({
    productId: line.productId,
    quantity: line.quantity,
    modifierIds: line.modifierIds,
    notes: line.notes,
  }))
}

/** Whether a group must be answered, and how many it takes. */
export function groupRuleLabel(group: Pick<MenuGroup, 'min' | 'max'>, say: (key: string, english: string) => string): string {
  const rule = group.min > 0
    ? say('checkout.group_required', 'required')
    : say('checkout.group_optional', 'optional')

  if (!(group.max > 1))
    return rule

  return rule + say('checkout.group_up_to', ', up to {max}').replace('{max}', String(group.max))
}

/** What an option adds, when it adds anything. */
export function optionPriceLabel(option: Pick<MenuOption, 'priceDeltaCents'>, price: (cents: number) => string): string {
  if (!option.priceDeltaCents)
    return ''

  return (option.priceDeltaCents > 0 ? ' +' : ' ') + price(option.priceDeltaCents)
}

/**
 * What every part of the cart shares: the page and its signals, whether this
 * is a table order, the state more than one part reads, and the lookups and
 * setters they all use. See `cartHandlers` in resources/functions/cart.ts.
 */
export function createCartCore(page: CartSignals, links: CartLinks) {
  const { slug } = page
  const search = new URLSearchParams(globalThis.location?.search)
  const tableCode = search.get('table') ?? ''
  const tabId = Number(search.get('tab'))
  const tableOrder = Boolean(tableCode) && Number.isSafeInteger(tabId) && tabId > 0

  /** State more than one part reads and writes. */
  const state = {
    /** The key that makes a placement idempotent, kept with the basket until it lands. */
    placementKey: null as string | null,
    /** A basket kept somewhere other than this browser: a group order, a tab. */
    basketStore: null as BasketStore | null,
    orderTimesLoaded: false,
    /** Bumped on every address change, so a slow lookup cannot overwrite a newer one. */
    addressVersion: 0,
    disposed: false,
  }
  const refreshQuote: CartLinks['refreshQuote'] = (...args) => links.refreshQuote(...args)

  /** Update one field of a grouped signal, keeping the rest. */
  function patch<T extends object>(signal: PageSignal<T>, field: keyof T & string, value: unknown): void {
    signal.set({ ...signal(), [field]: value } as T)
  }


  function setMenu(menu: Menu): void {
    page.menu.set(menu)
    if (!menu.passConfig?.autonomousDeliveryEnabled)
      patch(page.checkout, 'autonomousDelivery', false)
    else if (menu.passConfig.zeroTipWhenMatched !== false && page.checkout().autonomousDelivery)
      page.checkout.set({ ...page.checkout(), tipPercent: 0, tipCents: 0 })
  }

  function setCheckout(field: keyof CheckoutState & string, value: unknown): void {
    if (field === 'addressLine' || field === 'addressCity' || field === 'addressPostalCode') {
      state.addressVersion += 1
      page.checkout.set({ ...page.checkout(), [field]: value, address: null, pins: NO_PINS, addressError: '', addressUnavailable: false, addressBusy: false })
      void refreshQuote()
      return
    }
    patch(page.checkout, field, value)
  }
  /** Change one thing about the dish in the drawer. With the drawer closed there is nothing to change. */
  function setConfig(field: keyof DishConfig & string, value: unknown): void {
    const config = page.config()
    if (config)
      page.config.set({ ...config, [field]: value } as DishConfig)
  }

  function currency(): string {
    return page.placed()?.currency ?? page.menu()?.business.currency ?? 'usd'
  }

  /** A price, in the currency this business trades in. */
  function price(cents: number): string {
    return money(cents, currency())
  }

  /*
   * Every item on the menu, by id.
   *
   * The rows on the page are rendered from the server's view model, which
   * carries a name, a price and a photograph - enough to read. Ordering needs
   * the parts a reader does not see: modifier groups, their minimums and
   * maximums, and the allergens. Those come from the menu API, which is
   * fetched once when the page loads, and this is how a row's id finds them.
   */
  function itemsById(): Map<number, MenuItem> {
    return menuItems(page.menu())
  }

  function itemById(id: number): MenuItem | null {
    return itemsById().get(Number(id)) ?? null
  }

  function lines(): Array<Record<string, unknown>> {
    return requestLines(page.cart())
  }


  /* -------------------------------------------------- the steps of checkout -- */

  function setFlow(fields: Record<string, unknown>): void {
    page.flow.set({ ...page.flow(), ...fields })
  }

  function carried(): boolean {
    return page.checkout().fulfilment === 'delivery'
  }

  return {
    page,
    slug,
    search,
    tableCode,
    tabId,
    tableOrder,
    state,
    patch,
    setMenu,
    setCheckout,
    setConfig,
    currency,
    price,
    itemsById,
    itemById,
    lines,
    setFlow,
    carried,
  }
}

export type CartCore = ReturnType<typeof createCartCore>

/**
 * What one part of the cart calls in another, written out rather than
 * inferred: each part takes these as a parameter, so inferring them from the
 * parts themselves would be circular. `cartHandlers` checks the parts against
 * this, so a signature that drifts fails the typecheck there.
 */
export interface CartLinks {
  // basket
  addLine: (item: MenuItem, quantity: number, choices: Record<number, number[]>, note: string) => void
  basketSize: () => number
  forget: () => void
  itemCanBeAdded: (id: number) => boolean
  lineCents: (line: CartLine) => number
  qtyOf: (id: number) => number
  remember: (lines: CartLine[], source?: 'basket' | 'attempt') => void
  removeOne: (id: number) => void
  storedBasket: () => StoredBasket | null
  releasePending: () => void
  // dish
  openItem: (id: number) => void
  // timing
  refreshMenuTime: (force?: boolean) => Promise<void>
  refreshOrderTimes: () => Promise<void>
  reloadCheckoutTimes: () => Promise<void>
  updateMenuAndQuote: () => Promise<void>
  // placement
  checkoutReady: () => boolean
  placeOrder: () => Promise<void>
  refreshQuote: (reloadTimes?: boolean, notice?: string) => Promise<void>
  // checkout
  openSheet: (sheet: CheckoutSheet) => void
  placedPins: () => Partial<Record<PinKind, PinPoint>> | null
}
