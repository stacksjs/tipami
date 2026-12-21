import { indexCatalogItems as menuItems } from '@stacksjs/commerce/modifiers'
import { evaluateLineOffer, offerShowcasePrice, selectOffersForYou } from '../../../app/Shared/order-offers'
import { say } from '../../functions/i18n'
import type { CartCore, CartLinks } from './core'

/**
 * What the basket saves, and the deals and offers shown beside it.
 *
 * Part of `cartHandlers` (resources/functions/cart.ts), which builds every
 * part over one page and joins them. What this part needs from the others it
 * reaches through `links`, at call time, so the parts can call each other in
 * any direction without a load order.
 */
export function cartOffers(core: CartCore, links: CartLinks) {
  const { page, price, itemById } = core
  const lineCents: CartLinks['lineCents'] = (...args) => links.lineCents(...args)

  /** "You're saving $2.00 on this order", when a code, deal, loyalty reward, or Co-op Pass takes something off. */
  function cartTotalSavingsCents(): number {
    const q = page.quote()
    if (q) {
      const serverTotal = Number(q.totalSavingsCents ?? 0)
      if (serverTotal > 0)
        return serverTotal
      return Number(q.discountCents ?? 0) + Number(q.membershipSavingsCents ?? 0)
    }
    return page.cart().reduce((sum: number, line: any) => {
      const item = itemById(line.productId)
      if (!item?.offer)
        return sum
      const unitCents = Math.round(lineCents(line) / Math.max(1, line.quantity))
      return sum + evaluateLineOffer(unitCents, line.quantity, item.offer).savingsCents
    }, 0)
  }

  function savingLabel(): string {
    const cents = cartTotalSavingsCents()
    return cents > 0 ? say('order_flow.saving_inline', 'Saving {amount} with Co-op Pass and promotions').replace('{amount}', price(cents)) : ''
  }

  function savingHeadline(): string {
    const cents = cartTotalSavingsCents()
    return cents > 0 ? say('order_flow.saving_headline', 'Saving {amount}').replace('{amount}', price(cents)) : ''
  }

  function savingSubtext(): string {
    return page.quote()?.membershipActive
      ? say('order_flow.saving_sub_pass_offers', 'with Co-op Pass and offers')
      : say('order_flow.saving_sub_offers', 'with store offers and loyalty')
  }

  function lineOfferEval(line: any) {
    const item = itemById(line.productId)
    const unitCents = Math.round(lineCents(line) / Math.max(1, line.quantity))
    return {
      offer: item?.offer ?? null,
      eval: evaluateLineOffer(unitCents, line.quantity, item?.offer ?? null),
    }
  }

  function cartDiscountedSubtotalCents(): number {
    const raw = page.cart().reduce((sum: number, line: any) => sum + lineCents(line), 0)
    const deals = page.cart().reduce((sum: number, line: any) => sum + lineOfferEval(line).eval.savingsCents, 0)
    return Math.max(0, raw - deals)
  }

  function cartItemDealsSavingsCents(): number {
    return page.cart().reduce((sum: number, line: any) => sum + lineOfferEval(line).eval.savingsCents, 0)
  }

  function offersForYou(): any[] {
    const currentMenu = page.menu()
    if (!currentMenu)
      return []
    const allItems = Array.isArray(currentMenu.offersForYou) && currentMenu.offersForYou.length > 0
      ? currentMenu.offersForYou
      : [...menuItems(currentMenu).values()]
    const inCartIds = new Set<number>(page.cart().map((line: any) => Number(line.productId)))
    return selectOffersForYou(allItems, inCartIds, 6)
  }

  /*
   * A control's accessible name, with the dish in it, in the reader's word
   * order: "Add Pizza" reads "Pizza hinzufügen" in German, so the name goes
   * into the translation rather than being glued onto an English verb.
   */
  function addNamed(name: string): string {
    return say('cart.add_named', 'Add {name}').replace('{name}', name)
  }
  function addOneNamed(name: string): string {
    return say('cart.add_one_named', 'One more {name}').replace('{name}', name)
  }
  function removeNamed(name: string): string {
    return say('cart.remove_named', 'Remove {name}').replace('{name}', name)
  }
  function removeOneNamed(name: string): string {
    return say('cart.remove_one_named', 'One fewer {name}').replace('{name}', name)
  }

  function exclusiveDeals(): any[] {
    const currentMenu = page.menu()
    if (!currentMenu)
      return []
    return [...menuItems(currentMenu).values()]
      .filter((item: any) => Boolean(item.offer))
      .slice(0, 6)
      .map((item: any) => {
        const showcase = offerShowcasePrice(item.priceCents, item.offer)
        const now = price(showcase.nowCents)
        return {
          ...item,
          dealNow: showcase.quantity > 1 ? say('order_flow.two_for_price', '2 for {price}').replace('{price}', now) : now,
          dealWas: showcase.wasCents > showcase.nowCents ? price(showcase.wasCents) : '',
          openLabel: say('cart.open_named', 'Open {name}').replace('{name}', item.name),
          addLabel: say('cart.add_named', 'Add {name}').replace('{name}', item.name),
          addOneLabel: say('cart.add_one_named', 'One more {name}').replace('{name}', item.name),
        }
      })
  }

  return {
    cartTotalSavingsCents,
    savingLabel,
    savingHeadline,
    savingSubtext,
    lineOfferEval,
    cartDiscountedSubtotalCents,
    cartItemDealsSavingsCents,
    offersForYou,
    addNamed,
    addOneNamed,
    removeNamed,
    removeOneNamed,
    exclusiveDeals,
  }
}

export type CartOffers = ReturnType<typeof cartOffers>
