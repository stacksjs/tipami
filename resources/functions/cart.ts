import { cartBasket } from '../lib/cart/basket'
import { cartCheckout } from '../lib/cart/checkout'
import { createCartCore } from '../lib/cart/core'
import type { CartLinks } from '../lib/cart/core'
import { cartDish } from '../lib/cart/dish'
import { cartOffers } from '../lib/cart/offers'
import { cartPlacement } from '../lib/cart/placement'
import { cartTiming } from '../lib/cart/timing'
import {
  basketLine,
  basketLineCents,
  centsFrom,
  configuredCents,
  defaultChoices,
  groupRuleLabel,
  MAX_DOOR_PHOTOS,
  menuItems,
  newFlow,
  optionPriceLabel,
  requestLines,
  STORE_TIP_CENTS,
  TIP_PERCENTS,
  toggledChoices,
  unansweredGroup,
} from '../lib/cart/core'
import type * as Cart from '../lib/cart/core'

// Aliases rather than an `export type { ... }` list: the auto-import
// generator reads declarations, and these are part of what this module offers.
export type CartSignals = Cart.CartSignals
export type CartLine = Cart.CartLine
export type DishConfig = Cart.DishConfig
export type CheckoutState = Cart.CheckoutState
export type CheckoutAddress = Cart.CheckoutAddress
export type PlacedReceipt = Cart.PlacedReceipt
export type DoorPhoto = Cart.DoorPhoto
export type BasketStore = Cart.BasketStore
export type CheckoutStep = Cart.CheckoutStep
export type CheckoutSheet = Cart.CheckoutSheet
export type PinKind = Cart.PinKind

/** Pure basket, modifier selection, and line-total helpers delegated to `@stacksjs/commerce/modifiers`. */
export {
  basketLine,
  basketLineCents,
  centsFrom,
  configuredCents,
  defaultChoices,
  groupRuleLabel,
  MAX_DOOR_PHOTOS,
  menuItems,
  newFlow,
  optionPriceLabel,
  requestLines,
  STORE_TIP_CENTS,
  TIP_PERCENTS,
  toggledChoices,
  unansweredGroup,
}

/**
 * Ordering, on the restaurant's own page.
 *
 * This used to be a separate screen at `/order?business=<slug>`: you read a
 * menu on one page, then followed a link to a second copy of the same menu to
 * actually order from it. Two renderings of one list, one of them behind a
 * query string, and nothing on the first one you could press.
 *
 * So the menu on the place page is the menu you order from. The rows are
 * server-rendered - they are the same rows a reader and a search engine see -
 * and this module adds the parts that only make sense once somebody is
 * choosing: quantities, modifier groups, a note to the kitchen, and the basket
 * itself, which lives in a drawer rather than a column so the menu keeps the
 * width it was designed for.
 *
 * As with `placeHandlers`, the signals are declared by the page and passed in.
 * stx builds a page's setup from the signal declarations it can see in that
 * page's own script; a signal returned from a factory and destructured is
 * invisible to it, and every binding on the page then silently does nothing.
 *
 * Every price shown comes from the server. `/api/orders/quote` runs the same
 * `priceOrder` that placement runs, so the total somebody agrees to and the
 * total they are charged cannot drift apart. Nothing here adds up a bill.
 */
export function cartHandlers(page: Cart.CartSignals) {
  // Filled once every part exists; the parts only reach it when called.
  const links = {} as CartLinks
  const core = createCartCore(page, links)
  const { tableOrder } = core
  const basket = cartBasket(core, links)
  const dish = cartDish(core, links)
  const timing = cartTiming(core, links)
  const placement = cartPlacement(core, links)
  const checkout = cartCheckout(core, links)
  const offers = cartOffers(core, links)
  const { loadMenu } = dish
  const { restoreCart } = basket
  const { placeOrder } = placement
  const { loadAddresses } = checkout
  const { refreshOrderTimes, menuCanSchedule, refreshMenuTime } = timing

  async function load(): Promise<boolean> {
    if (basket.restorePending())
      await placeOrder()
    const refusal = !page.checkout().attemptPending && !page.placed() ? page.cartError() : ''
    if (!await loadMenu())
      return false
    if (!page.placed())
      restoreCart()
    if (refusal)
      page.cartError.set(refusal)
    if (!tableOrder)
      void loadAddresses()
    // Asked for every menu, not only ones with timed dishes: the facts above
    // the menu say how soon an order could arrive.
    if (!tableOrder && !page.checkout().attemptPending && !(page.menu()?.business.marketPaused ?? page.menu()?.business.ordersPaused)) {
      await refreshOrderTimes()
      if (menuCanSchedule() && page.checkout().scheduledFor)
        await refreshMenuTime()
    }
    return true
  }

  // Typed against CartLinks, so a part whose signature drifts fails here.
  const joined: CartLinks = { ...basket, ...dish, ...timing, ...placement, ...checkout, ...offers }
  Object.assign(links, joined)
  const { price, setCheckout, setConfig, itemById } = core
  const { addOne, basketFrom, cartSubtotal, clearCart, closeCart, dropoffLabel, forget, fulfilmentChoices, itemCanBeAdded, itemsLabel, linePrice, menuQuantityName, openCart, qtyOf, removeLine, removeOne, setCart, setFulfilment, setLineNote, setLineQuantity, syncFromStorage, unavailableItemInCart, useBasketStore } = basket
  const { addConfigured, allergenLine, applyPreset, chosenIn, closeItem, configCrossSell, configPrice, firstMissingGroup, groupProgress, groupRule, isPresetActive, openItem, optionPrice, quickAddCrossSell, quickRemoveCrossSell, setConfigQuantity, toggleChoice } = dish
  const { chooseTime, orderDays, orderFacts, orderSlots, pickScheduleDay, reloadCheckoutTimes, scheduleDays, scheduleSummary, scheduleWindows, setOrderDay, setOrderTime, timeCards, timeLabel } = timing
  const { addonItems, addonsTaken, addressPoint, applyPromo, backStep, cancelReview, chooseAddress, choosePinKind, closeSheet, confirmReview, continueCheckout, customTip, draftPinPoint, goToStep, openPins, openSheet, paymentChoices, paymentLabel, pinHelp, pinPoint, promoOffer, promoSummaryTitle, removePromo, saveAddress, savePins, saveSheet, setDraft, setPayment, setSummaryOpen, setTip, setTipPercent, startCheckout, startReview, storeTipLabel, tipHeadingLabel, tipPresets, toggleAutonomousDelivery, toggleStoreTip } = checkout
  const { retryDoorPhotos, addDoorPhotos, baseDeliveryCents, dispose, doorPhotosLabel, loyaltyRewardActionLabel, loyaltyRewardLabel, originalBaseDeliveryCents, originalPriorityFeeCents, placedBody, refreshQuote, removeDoorPhoto, startGroupSplit, toggleLoyaltyReward, toggleWalletCredit, walletCreditActionLabel, walletCreditBalanceLabel } = placement
  const { addNamed, addOneNamed, cartDiscountedSubtotalCents, cartItemDealsSavingsCents, cartTotalSavingsCents, exclusiveDeals, lineOfferEval, offersForYou, removeNamed, removeOneNamed, savingHeadline, savingLabel, savingSubtext } = offers

  return {
    load,
    loadMenu,
    restoreCart,
    itemById,
    itemCanBeAdded,
    menuCanSchedule,
    unavailableItemInCart,
    menuQuantityName,
    qtyOf,
    addOne,
    removeOne,
    openItem,
    closeItem,
    chosenIn,
    toggleChoice,
    setConfig,
    setConfigQuantity,
    configPrice,
    addConfigured,
    openCart,
    closeCart,
    setLineQuantity,
    setLineNote,
    removeLine,
    clearCart,
    linePrice,
    setCheckout,
    setFulfilment,
    setOrderDay,
    setOrderTime,
    orderDays,
    orderSlots,
    reloadCheckoutTimes,
    setTip,
    chooseAddress,
    saveAddress,
    placeOrder,
    price,
    allergenLine,
    groupRule,
    optionPrice,
    placedBody,
    fulfilmentChoices,
    cartSubtotal,
    startCheckout,
    continueCheckout,
    startGroupSplit,
    goToStep,
    backStep,
    addonItems,
    addonsTaken,
    setSummaryOpen,
    startReview,
    confirmReview,
    cancelReview,
    openSheet,
    closeSheet,
    setDraft,
    saveSheet,
    scheduleDays,
    scheduleWindows,
    pickScheduleDay,
    scheduleSummary,
    timeCards,
    orderFacts,
    chooseTime,
    timeLabel,
    tipPresets,
    setTipPercent,
    customTip,
    addressPoint,
    pinPoint,
    draftPinPoint,
    openPins,
    choosePinKind,
    savePins,
    pinHelp,
    paymentChoices,
    paymentLabel,
    setPayment,
    removePromo,
    applyPromo,
    promoOffer,
    savingLabel,
    savingHeadline,
    savingSubtext,
    cartTotalSavingsCents,
    cartDiscountedSubtotalCents,
    cartItemDealsSavingsCents,
    lineOfferEval,
    offersForYou,
    exclusiveDeals,
    addNamed,
    addOneNamed,
    removeNamed,
    removeOneNamed,
    toggleAutonomousDelivery,
    promoSummaryTitle,
    tipHeadingLabel,
    toggleStoreTip,
    walletCreditBalanceLabel,
    walletCreditActionLabel,
    toggleWalletCredit,
    toggleLoyaltyReward,
    loyaltyRewardLabel,
    loyaltyRewardActionLabel,
    storeTipLabel,
    useBasketStore,
    basketFrom,
    keepBasket: setCart,
    forgetBasket: forget,
    refreshQuote,
    itemsLabel,
    dropoffLabel,
    baseDeliveryCents,
    originalBaseDeliveryCents,
    originalPriorityFeeCents,
    retryDoorPhotos,
    addDoorPhotos,
    removeDoorPhoto,
    doorPhotosLabel,
    applyPreset,
    isPresetActive,
    groupProgress,
    firstMissingGroup,
    configCrossSell,
    quickAddCrossSell,
    quickRemoveCrossSell,
    dispose,
    syncFromStorage,
  }
}
