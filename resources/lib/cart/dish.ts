import { MAX_LINE_QUANTITY } from '../../../app/Actions/Order/order-limits'
import { configuredSelectionCents as configuredCents, defaultModifierChoices as defaultChoices } from '@stacksjs/commerce/modifiers'
import { toggledChoices, applyModifierPreset, matchesPreset, modifierGroupProgress, selectCrossSellGroups } from '../../../app/Shared/commerce-extensions'
import { pageLocale, say } from '../../functions/i18n'
import { scrollBehavior } from '../reduced-motion'
import type { CartCore, CartLinks, DishConfig } from './core'
import { groupRuleLabel, optionPriceLabel, unansweredGroup } from './core'

/**
 * One dish being chosen: its modifier groups, presets, quantity and the sides offered with it.
 *
 * Part of `cartHandlers` (resources/functions/cart.ts), which builds every
 * part over one page and joins them. What this part needs from the others it
 * reaches through `links`, at call time, so the parts can call each other in
 * any direction without a load order.
 */
export function cartDish(core: CartCore, links: CartLinks) {
  const { page, slug, tableOrder, setMenu, setCheckout, setConfig, price, itemById } = core
  const addLine: CartLinks['addLine'] = (...args) => links.addLine(...args)
  const itemCanBeAdded: CartLinks['itemCanBeAdded'] = (...args) => links.itemCanBeAdded(...args)
  const removeOne: CartLinks['removeOne'] = (...args) => links.removeOne(...args)

  /** Read the menu. False when it could not be read, so the page can say so and offer another try. */
  async function loadMenu(): Promise<boolean> {
    // The page's language, so offer badges and presets read like the rest of the page.
    const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/menu?${new URLSearchParams({ locale: pageLocale() })}`, { signal: AbortSignal.timeout(15_000) }).catch(() => null)
    const data = response?.ok ? (await response.json().catch(() => null))?.data : null
    if (!data)
      return false

    setMenu(data)

    /*
     * Keep what the page already shows as chosen, as long as this place offers
     * it. Defaulting to pickup at a delivery-only kitchen would show an address
     * field to nobody and hide it from everybody who needs it.
     */
    const { offersPickup, offersDelivery } = data.business
    const fulfilment = page.checkout().fulfilment === 'delivery'
      ? (offersDelivery || !offersPickup ? 'delivery' : 'pickup')
      : (offersPickup ? 'pickup' : 'delivery')
    setCheckout('fulfilment', tableOrder ? 'dine_in' : fulfilment)
    return true
  }

  /* ------------------------------------------------------------- the item -- */

  /**
   * Open one dish to configure it.
   *
   * The drawer is built from a copy of the choices rather than editing the
   * basket in place: somebody who opens an item, changes their mind about the
   * toppings and closes it again has not ordered anything, and should not have
   * changed anything either.
   */
  function openItem(id: number): void {
    const item = itemById(id)

    if (!item)
      return

    setAside = null
    page.config.set({
      item,
      quantity: 1,
      choices: defaultChoices(item),
      note: '',
      error: '',
    })
  }

  /** The dish that was being set up when a side with its own choices was opened from it. */
  let setAside: DishConfig | null = null

  /** Close the drawer, or go back to the dish a side was opened from. */
  function closeItem(): void {
    const back = setAside
    setAside = null
    page.config.set(back)
  }

  function chosenIn(groupId: number, optionId: number): boolean {
    const config = page.config()

    if (!config)
      return false

    return (config.choices[groupId] ?? []).includes(optionId)
  }

  /** Tick or untick one option, within the group's own rules. See `toggledChoices`. */
  function toggleChoice(group: any, optionId: number, step?: 1 | -1): void {
    const config = page.config()

    if (!config)
      return

    const next = toggledChoices(group, config.choices[group.id] ?? [], optionId, step)

    if (next)
      page.config.set({ ...config, choices: { ...config.choices, [group.id]: next }, error: '' })
  }

  /** Apply one of the "Most popular" preset combinations to the open dish drawer. */
  function applyPreset(preset: { choices: Record<number, number[]> }): void {
    const config = page.config()
    if (!config)
      return
    page.config.set({ ...config, choices: applyModifierPreset(config.item, preset), error: '' })
  }

  /** Live completion & count progress for one modifier group in the open dish drawer. */
  function groupProgress(group: any) {
    const config = page.config()
    return modifierGroupProgress(group, config?.choices?.[group.id])
  }

  /** First unanswered required modifier group on the currently open dish, if any. */
  function firstMissingGroup(): any | null {
    const config = page.config()
    if (!config)
      return null
    return unansweredGroup(config.item, config.choices)
  }

  /** Check whether the current dish drawer selections match a popular preset. */
  function isPresetActive(preset: { choices: Record<number, number[]> }): boolean {
    const config = page.config()
    return !!config && matchesPreset(config.choices, preset)
  }

  /** Cross-sell sides, desserts, and more-to-explore items for the open dish drawer. */
  function configCrossSell(): { sides: any[], desserts: any[], moreToExplore: any[] } {
    const config = page.config()
    const currentMenu = page.menu()
    if (!config || !currentMenu?.sections)
      return { sides: [], desserts: [], moreToExplore: [] }
    return selectCrossSellGroups(currentMenu.sections, config.item.id, { sides: 4, desserts: 4, explore: 6 })
  }

  /** Quick-add a complementary side/dessert/explore dish directly from inside the dish drawer. */
  function quickAddCrossSell(itemId: number): void {
    const item = itemById(itemId)
    if (!item || !itemCanBeAdded(itemId))
      return
    const defaults = defaultChoices(item)
    if (unansweredGroup(item, defaults)) {
      const first = setAside ?? page.config()
      openItem(itemId)
      setAside = first
      return
    }
    addLine(item, 1, defaults, '')
  }

  /** Decrement or remove one unit of a cross-sell side/dessert directly from inside the dish drawer. */
  function quickRemoveCrossSell(itemId: number): void {
    removeOne(itemId)
  }

  function setConfigQuantity(quantity: number): void {
    setConfig('quantity', Math.max(1, Math.min(MAX_LINE_QUANTITY, quantity)))
  }

  /**
   * What one of these costs as currently configured.
   *
   * Shown on the drawer's button so the price moves as options are ticked. It
   * is not what anybody is charged: the quote endpoint prices the order, and
   * this is only the number on the button that made them press it.
   */
  function configPriceCents(): number {
    return configuredCents(page.config())
  }

  function configPrice(): string {
    return price(configPriceCents())
  }

  /** Add what the drawer is showing, if every required group has an answer. */
  function addConfigured(): void {
    const config = page.config()

    if (!config || !itemCanBeAdded(config.item.id))
      return

    const unanswered = unansweredGroup(config.item, config.choices)
    if (unanswered) {
      setConfig('error', say('cart.group_needs_choice', 'Pick an option for "{group}".').replace('{group}', unanswered.name))
      const el = globalThis.document?.getElementById?.(`dish-group-${unanswered.id}`)
      el?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'center' })
      return
    }

    addLine(config.item, config.quantity, config.choices, config.note)
    closeItem()
  }

  /** What a dish contains, named in the language being read. */
  function allergenLine(allergens: string[]): string {
    const named = (allergens || []).map(code => say(`allergen.${code}`, String(code)))

    return say('checkout.contains', 'Contains {allergens}').replace('{allergens}', named.join(', '))
  }

  /** Whether a group must be answered, and how many it takes. */
  function groupRule(group: any): string {
    return groupRuleLabel(group, say)
  }

  /** What an option adds, when it adds anything. */
  function optionPrice(option: any): string {
    return optionPriceLabel(option, price)
  }

  return {
    loadMenu,
    openItem,
    closeItem,
    chosenIn,
    toggleChoice,
    applyPreset,
    groupProgress,
    firstMissingGroup,
    isPresetActive,
    configCrossSell,
    quickAddCrossSell,
    quickRemoveCrossSell,
    setConfigQuantity,
    configPriceCents,
    configPrice,
    addConfigured,
    allergenLine,
    groupRule,
    optionPrice,
  }
}

export type CartDish = ReturnType<typeof cartDish>
