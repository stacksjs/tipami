import type { I18n } from '@stacksjs/i18n/client'
import type { NativeCraft } from '@stacksjs/stx/native'
import type { Menu } from '../../app/Actions/Order/menu'
import type { ReservationSlot } from '../../app/Shared/commerce-extensions'
import type { NativeApi } from '../functions/native-api'
import type { nativeCheckout } from './native-checkout'
import type { NativeReadable, NativeWritable } from './native-signal'

/*
 * What a shopper does with a place on its native screen besides ordering from
 * its menu: join the pass, book a table, check in, put it on a list, join its
 * waitlist, join a farm share, rescue a surplus bag, and claim it as its
 * owner. Each one is a request as the current shopper, whose answer only
 * lands while the screen is open and the shopper has not changed. The screen
 * declares the signals and hands them here.
 */

type Shopper = ReturnType<typeof nativeCheckout>

export interface ReservationConfirmation { confirmationCode: string, reservedDate: string, timeLabel: string, partySize: number }
export interface SurplusBag { id: number, title: string, description: string, originalPriceCents: number, rescuePriceCents: number, savingsPercent: number, quantityRemaining: number, pickupStart: string, pickupEnd: string, currency: string }
export interface SurplusNotice { bagId: number, uncertain: boolean, message: string }
export type ClaimIntent = 'claim_orders' | 'claim_manage' | 'update_info' | 'remove_listing'

export interface NativePlaceActionsPage {
  craft: NativeCraft
  api: Pick<NativeApi, 'bindSession' | 'readPublic' | 'readToken' | 'send'>
  copy: I18n
  slug: string
  active: () => boolean
  shopper: () => Shopper
  loadVersion: () => number
  menu: NativeReadable<Menu | null>
  checkoutReady: NativeReadable<boolean>
  draftName: NativeReadable<string>
  coopPassActive: NativeWritable<boolean>
  coopPassBusy: NativeWritable<boolean>
  coopPassError: NativeWritable<boolean>
  resPartySize: NativeReadable<number>
  resDayOffset: NativeWritable<number>
  resSlots: NativeWritable<ReservationSlot[]>
  resDate: NativeWritable<string>
  resLoadFailed: NativeWritable<boolean>
  resBookingOpen: NativeWritable<boolean>
  resSelectedSlot: NativeWritable<string>
  resGuestName: NativeReadable<string>
  resBusy: NativeWritable<boolean>
  resError: NativeWritable<string>
  resConfirmed: NativeWritable<ReservationConfirmation | null>
  checkedIn: NativeWritable<boolean>
  checkinBusy: NativeWritable<boolean>
  listPickerOpen: NativeWritable<boolean>
  myLists: NativeWritable<Array<{ slug: string, title: string }>>
  listBusy: NativeWritable<boolean>
  listNotice: NativeWritable<string>
  waitlistJoined: NativeWritable<{ uuid: string, position: number, quotedWaitMinutes: number, guestName: string } | null>
  waitlistError: NativeWritable<boolean>
  waitlistBusy: NativeWritable<boolean>
  joiningPlan: NativeWritable<any>
  shareName: NativeReadable<string>
  shareFulfilment: NativeWritable<'pickup' | 'delivery'>
  shareNote: NativeWritable<string>
  joiningShare: NativeWritable<boolean>
  shareError: NativeWritable<string>
  joinedShare: NativeWritable<{ planName: string, nextBoxAt?: string | null } | null>
  surplusBags: NativeWritable<SurplusBag[]>
  surplusCodes: NativeWritable<Record<number, string>>
  surplusBusyId: NativeWritable<number | null>
  surplusNotice: NativeWritable<SurplusNotice | null>
  claimOpen: NativeWritable<boolean>
  claimIntent: NativeReadable<ClaimIntent>
  claimName: NativeWritable<string>
  claimEmail: NativeWritable<string>
  claimPhone: NativeWritable<string>
  claimBusy: NativeWritable<boolean>
  claimError: NativeWritable<string>
  claimSentRef: NativeWritable<string>
  claimVerificationSent: NativeWritable<boolean>
}

export function nativePlaceActions(page: NativePlaceActionsPage) {
  const { craft, api, copy, slug } = page
  const placePath = `/api/businesses/${encodeURIComponent(slug)}`
  /** The answer is for the shopper who asked, on the screen that is still open. */
  const stillFor = (buyer: Shopper) => page.active() && buyer === page.shopper()

  async function activateCoopPass() {
    if (page.coopPassBusy() || page.coopPassActive())
      return
    const shopper = page.shopper()
    page.coopPassBusy.set(true)
    page.coopPassError.set(false)
    try {
      const buyer = await api.bindSession()
      if (!buyer.scope.startsWith('session:')) {
        craft.navigation.open('/account')
        return
      }
      const res = await buyer.send('/api/membership/activate', 'POST', { currency: page.menu()?.business.currency || 'usd' })
      if (!stillFor(shopper) || !await buyer.current())
        return
      // A paid pass is bought on Stripe's page; the subscription webhook switches it on.
      if (res.ok && typeof res.body?.data?.checkoutUrl === 'string' && craft.browser)
        await craft.browser.open(String(res.body.data.checkoutUrl), { mode: 'safari' })
      else if (res.ok && res.body?.data?.pass?.active === true)
        page.coopPassActive.set(true)
      else if (res.status === 401)
        craft.navigation.open('/account')
      else
        page.coopPassError.set(true)
    }
    catch {
      if (stillFor(shopper))
        page.coopPassError.set(true)
    }
    finally {
      if (page.active())
        page.coopPassBusy.set(false)
    }
  }

  async function loadCoopPass(buyer: Shopper, version: number) {
    try {
      if (!await api.readToken())
        return
      const res = await buyer.send('/api/loyalty')
      if (stillFor(buyer) && version === page.loadVersion() && res.ok && res.body?.data?.membership?.active === true)
        page.coopPassActive.set(true)
    }
    catch {}
  }

  let slotsVersion = 0

  /** The times for a day counted from the restaurant's today, which the phone may already be past. */
  async function loadReservationSlots() {
    const version = ++slotsVersion
    const res = await api.readPublic(`${placePath}/reservations?day=${page.resDayOffset()}&partySize=${page.resPartySize()}`).catch(() => null)
    if (!page.active() || version !== slotsVersion)
      return
    const loaded = Boolean(res?.ok) && Array.isArray(res?.body?.data?.slots)
    page.resLoadFailed.set(!loaded)
    const slots: ReservationSlot[] = loaded ? res!.body.data.slots : []
    page.resSlots.set(slots)
    page.resDate.set(loaded ? String(res!.body.data.date) : '')
    if (!slots.some(slot => slot.time === page.resSelectedSlot()))
      page.resSelectedSlot.set('')
  }

  /** Until the new day's times arrive there is no day to book: the old ones are another day's. */
  function chooseReservationDay(offset: number) {
    page.resDayOffset.set(offset)
    page.resSlots.set([])
    page.resDate.set('')
    page.resSelectedSlot.set('')
    return loadReservationSlots()
  }

  function toggleReservation() {
    page.resBookingOpen.set(!page.resBookingOpen())
    if (!page.resSlots().length)
      void loadReservationSlots()
  }

  async function submitReservation() {
    if (page.resBusy())
      return
    page.resError.set('')
    if (!page.resSelectedSlot() || !page.resDate()) {
      page.resError.set(copy.t('dine_out.reservation_invalid_time'))
      return
    }
    if (page.resGuestName().trim().length < 2) {
      page.resError.set(copy.t('dine_out.reservation_invalid_name'))
      return
    }
    page.resBusy.set(true)
    try {
      const buyer = await api.bindSession()
      const res = await buyer.send(`${placePath}/reservations`, 'POST', {
        guestName: page.resGuestName().trim(),
        partySize: page.resPartySize(),
        date: page.resDate(),
        time: page.resSelectedSlot(),
      })
      if (!page.active())
        return
      if (!res.ok || !res.body?.data) {
        page.resError.set(String(res.body?.message || copy.t('dine_out.reservation_failed')))
        return
      }
      page.resConfirmed.set({
        confirmationCode: String(res.body.data.confirmationCode),
        reservedDate: String(res.body.data.reservedDate),
        timeLabel: String(res.body.data.timeLabel),
        partySize: Number(res.body.data.partySize),
      })
      page.resBookingOpen.set(false)
    }
    catch {
      if (page.active())
        page.resError.set(copy.t('dine_out.reservation_failed'))
    }
    finally {
      if (page.active())
        page.resBusy.set(false)
    }
  }

  let checkinId = 0

  async function checkIn() {
    if (!slug || !page.checkoutReady() || page.checkinBusy())
      return
    const buyer = page.shopper()
    page.checkinBusy.set(true)
    try {
      // Pressed again, it is taken back.
      if (page.checkedIn() && checkinId) {
        const undone = await buyer.send(`/api/checkins/${checkinId}`, 'DELETE')
        if (stillFor(buyer) && (undone?.ok || undone?.status === 404)) {
          checkinId = 0
          page.checkedIn.set(false)
        }
        return
      }
      const res = await buyer.send(`${placePath}/checkins`, 'POST', {})
      if (stillFor(buyer) && res?.ok) {
        checkinId = Number(res.body?.data?.id ?? 0)
        page.checkedIn.set(true)
        void craft.haptics?.notification?.('success')
      }
    }
    catch {}
    finally {
      if (stillFor(buyer))
        page.checkinBusy.set(false)
    }
  }

  async function toggleListPicker() {
    if (!page.checkoutReady())
      return
    const next = !page.listPickerOpen()
    page.listPickerOpen.set(next)
    page.listNotice.set('')
    if (!next)
      return
    const buyer = page.shopper()
    page.listBusy.set(true)
    try {
      const res = await buyer.send('/api/lists/mine')
      if (stillFor(buyer) && res?.ok) {
        const items = Array.isArray(res.body?.data) ? res.body.data : []
        page.myLists.set(items.map((entry: any) => ({ slug: String(entry.slug), title: String(entry.title) })))
      }
    }
    catch {}
    finally {
      if (stillFor(buyer))
        page.listBusy.set(false)
    }
  }

  async function addToList(listSlug: string) {
    if (!slug || !listSlug || page.listBusy() || !page.checkoutReady())
      return
    const buyer = page.shopper()
    page.listBusy.set(true)
    page.listNotice.set('')
    try {
      const res = await buyer.send(`/api/lists/${encodeURIComponent(listSlug)}/items`, 'POST', { businessSlug: slug })
      if (stillFor(buyer) && res?.ok) {
        page.listNotice.set(copy.t('social.added_to_list'))
        page.listPickerOpen.set(false)
        void craft.haptics?.notification?.('success')
      }
    }
    catch {}
    finally {
      if (stillFor(buyer))
        page.listBusy.set(false)
    }
  }

  async function joinWaitlist() {
    if (!slug || !page.checkoutReady() || page.waitlistBusy() || page.waitlistJoined())
      return
    const buyer = page.shopper()
    page.waitlistBusy.set(true)
    page.waitlistError.set(false)
    try {
      const res = await buyer.send(`${placePath}/waitlist`, 'POST', {
        guestName: page.draftName().trim() || 'Guest',
        partySize: 2,
      })
      if (!stillFor(buyer))
        return
      if (res?.ok && res.body?.data?.uuid) {
        page.waitlistJoined.set(res.body.data)
        void craft.haptics?.notification?.('success')
      }
      else {
        page.waitlistError.set(true)
      }
    }
    catch {
      if (stillFor(buyer))
        page.waitlistError.set(true)
    }
    finally {
      if (stillFor(buyer))
        page.waitlistBusy.set(false)
    }
  }

  async function leaveWaitlist() {
    const entry = page.waitlistJoined()
    if (!entry || page.waitlistBusy())
      return
    const buyer = page.shopper()
    page.waitlistBusy.set(true)
    page.waitlistError.set(false)
    try {
      const res = await buyer.send(`/api/waitlist/${encodeURIComponent(entry.uuid)}`, 'DELETE')
      if (stillFor(buyer)) {
        if (res?.ok)
          page.waitlistJoined.set(null)
        else
          page.waitlistError.set(true)
      }
    }
    catch {
      if (stillFor(buyer))
        page.waitlistError.set(true)
    }
    finally {
      if (stillFor(buyer))
        page.waitlistBusy.set(false)
    }
  }

  function openSharePlan(plan: any) {
    if (!page.checkoutReady() || plan?.ordersPaused)
      return
    page.joiningPlan.set(plan)
    page.shareFulfilment.set(plan?.offersPickup ? 'pickup' : 'delivery')
    page.shareNote.set('')
    page.shareError.set('')
    void craft.haptics?.selection?.()
  }

  async function joinShare() {
    const plan = page.joiningPlan()
    if (!plan || page.joiningShare() || !page.checkoutReady())
      return
    const buyer = page.shopper()
    page.joiningShare.set(true)
    page.shareError.set('')
    try {
      const res = await buyer.send('/api/csa/join', 'POST', {
        planId: plan.id,
        name: page.shareName().trim() || 'Guest',
        fulfilment: page.shareFulfilment(),
        note: page.shareNote().trim(),
      })
      if (!stillFor(buyer))
        return
      const data = res?.body?.data
      if (!res?.ok) {
        page.shareError.set(res?.body?.message || copy.t('shares.request_failed'))
        return
      }
      if (data?.checkoutUrl && craft.browser) {
        await craft.browser.open(String(data.checkoutUrl), { mode: 'safari' })
        page.joiningPlan.set(null)
        return
      }
      page.joinedShare.set({ planName: plan.name, nextBoxAt: data?.nextBoxAt ?? null })
      page.joiningPlan.set(null)
      void craft.haptics?.notification?.('success')
    }
    catch {
      if (stillFor(buyer))
        page.shareError.set(copy.t('shares.request_failed'))
    }
    finally {
      if (stillFor(buyer))
        page.joiningShare.set(false)
    }
  }

  async function reserveSurplus(bagId: number) {
    if (page.surplusBusyId() !== null)
      return
    const buyer = page.shopper()
    page.surplusBusyId.set(bagId)
    page.surplusNotice.set(null)
    try {
      const { confirmation, message } = await buyer.reserveRescueBag(bagId)
      if (!await buyer.current() || !stillFor(buyer))
        return
      if (!confirmation) {
        page.surplusNotice.set({ bagId, uncertain: false, message: message || copy.t('tipami_features.rescue_error') })
        return
      }
      page.surplusBags.set(page.surplusBags().map(b => b.id === bagId ? { ...b, quantityRemaining: confirmation.quantityRemaining } : b))
      page.surplusCodes.set({ ...page.surplusCodes(), [bagId]: confirmation.pickupCode })
      void craft.haptics?.notification?.('success')
    }
    catch {
      if (stillFor(buyer))
        page.surplusNotice.set({ bagId, uncertain: true, message: copy.t('tipami_features.rescue_unconfirmed') })
    }
    finally {
      if (stillFor(buyer))
        page.surplusBusyId.set(null)
    }
  }

  const claimFields = { name: page.claimName, email: page.claimEmail, phone: page.claimPhone }

  function setClaimField(change: { name: keyof typeof claimFields, value: string }) {
    claimFields[change.name]?.set(change.value)
  }

  async function submitClaim() {
    if (page.claimBusy() || !slug)
      return
    page.claimBusy.set(true)
    page.claimError.set('')
    void craft.haptics?.selection?.()
    try {
      const res = await api.send(`${placePath}/claim`, 'POST', {
        name: page.claimName().trim(),
        email: page.claimEmail().trim(),
        phone: page.claimPhone().trim(),
        intent: page.claimIntent(),
        role: 'owner',
      })
      if (!res.ok) {
        page.claimError.set(String(res.body?.message || copy.t('common.error')))
        return
      }
      void craft.haptics?.notification?.('success')
      page.claimVerificationSent.set(res.body?.data?.verificationSent === true)
      page.claimSentRef.set(String(res.body?.data?.referenceCode || 'OK'))
      page.claimOpen.set(false)
    }
    catch {
      page.claimError.set(copy.t('common.error'))
    }
    finally {
      if (page.active())
        page.claimBusy.set(false)
    }
  }

  return {
    activateCoopPass,
    loadCoopPass,
    loadReservationSlots,
    chooseReservationDay,
    toggleReservation,
    submitReservation,
    checkIn,
    toggleListPicker,
    addToList,
    joinWaitlist,
    leaveWaitlist,
    openSharePlan,
    joinShare,
    reserveSurplus,
    setClaimField,
    submitClaim,
  }
}
