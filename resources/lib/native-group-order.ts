import type { GroupWithRows } from './group-member-rows'
import { withMemberKeys } from './group-member-rows'
import type { I18n } from '@stacksjs/i18n/client'
import type { NativeCraft } from '@stacksjs/stx/native'
import type { GroupLineView, GroupView } from '../../app/Actions/Order/group'
import type { GroupBill } from '../../app/Actions/Order/group-split'
import type { NativeApi } from '../functions/native-api'
import type { GroupResumeLifecycleState, GroupResumeSkipReason, GroupResumeTrigger } from './native-group-resume'
import type { NativeBasketLine, NativeGroupMembership, nativeCheckout } from './native-checkout'
import type { NativeReadable, NativeWritable } from './native-signal'
import { useDebounce } from '@stacksjs/stx/composables/use-timer'
import { scheduledTimeLabel } from '../../app/Shared/order-time'
import { nativeLocalizedPath } from '../functions/native-language'
import { encodeGroupResumeTrace, GROUP_RESUME_TRACE_HEADER, normalizeLifecycleState } from './native-group-resume'

/*
 * Group orders on the native place screen, as the web page runs them
 * (resources/functions/group-order.ts): somebody starts one here and shares
 * its link, everybody who opens it adds what they want under their own name,
 * and the person who started it checks out once for all of it. For a member
 * the basket on this screen is their part of the group: every change is
 * written to the group, and what the group holds for them is what the basket
 * shows.
 *
 * A split group is paid share by share: each diner's bill ("my share") is read
 * from the group's split, paid in the browser, and the host places the order
 * once everybody has paid.
 *
 * The screen declares the signals (stx wires a template only to the signals in
 * the screen's own script) and hands them to `nativeGroupOrder`, which keeps
 * the requests, their ordering and the polling.
 */

type NativeCheckout = ReturnType<typeof nativeCheckout>
export type NativeGroup = GroupWithRows

/** How often the screen asks what the others have added, while somebody is looking at it. */
export const GROUP_POLL_MS = 5000

/** Whether a group can still be added to or checked out. */
export function groupLive(value: GroupView | null | undefined): boolean {
  return Boolean(value) && (value!.status === 'open' || value!.status === 'locked')
}

/** A group's code from a link, or '' for anything that is not one. */
export function groupCodeFrom(value: unknown): string {
  const code = typeof value === 'string' ? value : ''
  return /^[a-z0-9]{20,40}$/i.test(code) ? code.toLowerCase() : ''
}

/** A basket as the group stores it: what was chosen, and nothing a client could misstate about its price. */
export function groupWire(lines: Array<Pick<NativeBasketLine, 'productId' | 'quantity' | 'modifierIds' | 'notes'>>) {
  return lines.map(line => ({
    productId: line.productId,
    quantity: line.quantity,
    modifierIds: [...(line.modifierIds ?? [])].map(Number).sort((a, b) => a - b),
    notes: line.notes ?? '',
  }))
}

/** The group's copy of some lines, as basket lines. */
export function basketFromGroup(lines: GroupLineView[]): NativeBasketLine[] {
  return lines.map(line => ({
    productId: line.productId,
    quantity: line.quantity,
    modifierIds: [...line.modifierIds],
    notes: line.notes ?? '',
    key: JSON.stringify([line.productId, line.modifierIds, line.notes ?? '']),
    name: line.name,
    labels: line.labels ?? [],
    unitCents: line.unitCents,
  }))
}

/** What the group holds under the viewer's own name. */
export function myGroupLines(current: GroupView | null): GroupLineView[] {
  return current?.members.find(member => member.mine)?.lines ?? []
}

/** What one member's lines come to. */
export function groupLineCents(member: { lines: GroupLineView[] }): number {
  return member.lines.reduce((sum, line) => sum + line.lineCents, 0)
}

/** The other members who have put something in, as the person checking out sees them. */
export function groupOthersWithLines(current: NativeGroup | null): NativeGroup['members'] {
  return current ? current.members.filter(member => !member.mine && member.lines.length > 0) : []
}

/** How many things the others have put in. */
export function groupOthersQuantity(members: GroupView['members']): number {
  return members.reduce((total, member) => total + member.lines.reduce((sum, line) => sum + line.quantity, 0), 0)
}

/** What the banner over a group says about it, as a locale key and its values. */
export function groupBannerCopy(current: GroupView | null, billStatus?: GroupBill['status']): { key: string, values?: Record<string, string> } | null {
  if (!current)
    return null
  if (current.split && (current.status === 'expired' || current.status === 'cancelled'))
    return { key: 'group_order.payment_closed' }
  if (current.status === 'ordered')
    return { key: billStatus === 'cancelled' ? 'group_order.cancelled' : 'group_order.placed' }
  if (current.status === 'cancelled')
    return { key: 'group_order.cancelled' }
  if (current.status === 'expired')
    return { key: 'group_order.expired' }
  if (current.split)
    return { key: 'group_order.split_banner' }
  if (current.isHost)
    return { key: 'group_order.banner_host' }
  if (current.status === 'locked')
    return { key: 'group_order.banner_locked', values: { name: current.hostName } }
  return { key: 'group_order.banner_guest', values: { name: current.hostName } }
}

/** The receipt line for my share once it is paid, or returned: '' until then. */
export function shareReceiptLabel(copy: Pick<I18n, 't'>, bill: GroupBill | null): string {
  const current = bill?.share
  const receipt = bill?.receipt
  if (!current || !receipt || current.uuid !== receipt.reference)
    return ''
  const refunded = current.status === 'refunded' || (receipt.refundedCents > 0 && receipt.refundedCents >= current.amountCents)
  return copy.t(refunded ? 'group_order.returned' : 'group_order.paid') + ' · ' + receipt.reference.slice(0, 8)
}

/** How a split group's order reaches the table, and when. */
export function billHandoffLabel(copy: Pick<I18n, 't' | 'locale'>, bill: GroupBill | null): string {
  if (!bill || (bill.fulfilment !== 'delivery' && bill.fulfilment !== 'pickup'))
    return ''
  const method = copy.t(bill.fulfilment === 'delivery' ? 'order.delivery' : 'order.pickup')
  return bill.scheduledFor
    ? method + ' · ' + scheduledTimeLabel(bill.scheduledFor, bill.timeZone || 'UTC', copy.locale)
    : method
}

/** By when the host has to place a split group's order. */
export function billDeadlineLabel(copy: Pick<I18n, 'locale'>, bill: GroupBill | null): string {
  return bill?.placeBy ? scheduledTimeLabel(bill.placeBy, bill.timeZone || 'UTC', copy.locale) : ''
}

/** Whether everybody at a split table has paid, so the host may place it. */
export function billReadyToPlace(bill: GroupBill | null): boolean {
  return Boolean(bill?.status === 'locked' && bill.isHost && bill.diners.length && bill.diners.every(diner => diner.status === 'paid'))
}

export interface NativeGroupPage {
  craft: NativeCraft
  api: Pick<NativeApi, 'origin'>
  copy: I18n
  slug: string
  /** The shopper this screen acts for now. A new one replaces it when the account changes. */
  checkout: () => NativeCheckout
  /** Whether the screen is still mounted. */
  active: () => boolean
  checkoutReady: NativeReadable<boolean>
  /** The place's name, for the invitation a host shares. */
  placeName: NativeReadable<string>
  canStartGroup: NativeReadable<boolean>
  /** Bring the group banner into view (after my share is paid). */
  showBanner: () => void
  cart: NativeWritable<NativeBasketLine[]>
  group: NativeWritable<NativeGroup | null>
  bill: NativeWritable<GroupBill | null>
  processingShare: NativeWritable<boolean>
  groupSheet: NativeWritable<'' | 'start' | 'join'>
  groupName: NativeWritable<string>
  groupError: NativeWritable<string>
  groupLinkError: NativeWritable<'' | 'missing' | 'unavailable'>
  groupBusy: NativeWritable<boolean>
  groupSaving: NativeWritable<boolean>
  groupJoined: NativeReadable<boolean>
  groupHost: NativeReadable<boolean>
  groupUpdating: NativeReadable<boolean>
  sharePending: NativeReadable<boolean>
}

export function nativeGroupOrder(page: NativeGroupPage) {
  const { craft, copy, slug, cart, group, bill, groupSheet, groupName, groupError, groupLinkError, groupBusy, groupSaving } = page
  const active = page.active
  const checkout = page.checkout

  let billRead = 0
  let billReadInFlight: number | undefined
  let checkedShare = ''
  let retryGroupCode = ''
  let groupMyName = ''
  let groupQueued: NativeBasketLine[] | null = null
  let groupLastSent = ''
  let groupMembership = 0
  let groupRead = 0
  let groupReadInFlight: number | undefined
  let groupLinkRequest = 0
  let openingGroup = false
  let pendingGroupResume: {
    foregroundAt: number
    activeFocused: boolean
    activeState: GroupResumeLifecycleState
    activeGroupLive: boolean
    skipReason: GroupResumeSkipReason
  } | null = null
  const refreshGroupLater = useDebounce(() => refreshVisibleGroup('poll'), GROUP_POLL_MS)

  function clearBill() {
    billRead++
    bill.set(null)
    page.processingShare.set(false)
    checkedShare = ''
  }

  async function loadBill(code: string) {
    const owner = checkout()
    const request = ++billRead
    billReadInFlight = request
    const valid = () => active() && owner === checkout() && request === billRead && group()?.code === code && group()?.split
    const path = '/api/groups/' + encodeURIComponent(code) + '/split'
    try {
      const res = await owner.send(path + '/mine')
      if (!valid())
        return
      const next: GroupBill = res.body?.data
      if (!res.ok || next?.businessSlug !== slug) {
        bill.set(null)
        throw new Error()
      }
      // Reconcile the existing Stripe intent on cold start and browser return.
      // Loading a bill alone must never create an intent.
      let processing = false
      if (next.status === 'locked' && next.hasCard && next.share?.status === 'pending' && checkedShare !== next.share.uuid) {
        const verified = await owner.send(path + '/' + encodeURIComponent(next.share.uuid) + '/card', 'POST', { verify: true })
        if (!valid())
          return
        if (!verified.ok)
          throw new Error()
        processing = verified.body?.data?.processing === true
        if (!processing)
          checkedShare = next.share.uuid
        if (verified.body?.data?.paid || verified.body?.data?.canceled)
          return void loadBill(code)
      }
      page.processingShare.set(processing)
      const previousReceipt = bill()?.receipt?.reference
      bill.set(next)
      if (next.receipt && next.share && next.receipt.reference === next.share.uuid && previousReceipt !== next.receipt.reference) {
        if (next.status === 'locked' && next.share.status === 'paid')
          page.showBanner()
        void owner.acknowledgeGroupPayment(code, next.share.uuid).catch(() => {})
      }
      if (groupError() === copy.t('group_order.unavailable'))
        groupError.set('')
    }
    catch {
      if (valid())
        groupError.set(copy.t('group_order.unavailable'))
    }
    finally {
      if (billReadInFlight === request)
        billReadInFlight = undefined
    }
  }

  /** Pay my share, stop the card that was holding it, or (the host) place the paid order. */
  async function billAction(action: 'pay' | 'cancel' | 'place') {
    const code = group()?.code
    const uuid = bill()?.share?.uuid
    if (!code || page.groupUpdating() || (action === 'place' ? !billReadyToPlace(bill()) : !uuid || !page.sharePending()))
      return
    const owner = checkout()
    const membership = groupMembership
    const valid = () => active() && owner === checkout() && membership === groupMembership && group()?.code === code
    const path = '/api/groups/' + encodeURIComponent(code) + '/split/'
    groupRead++
    billRead++
    groupBusy.set(true)
    groupError.set('')
    try {
      const suffix = action === 'place' ? 'place' : encodeURIComponent(uuid!) + (action === 'pay' ? '/native' : '/card')
      const res = await owner.send(path + suffix, 'POST', action === 'cancel' ? { cancel: true } : {})
      if (!valid())
        return
      if (!res.ok)
        throw new Error()
      if (action === 'pay') {
        if (!craft.browser)
          throw new Error()
        const url = await owner.groupPaymentBrowserPath(res.body.data.path, code, uuid!)
        if (!await owner.current() || !valid() || !groupIsVisible())
          return
        const result = await craft.browser.open(page.api.origin + nativeLocalizedPath(url, copy.locale), { mode: 'auth', callbackScheme: 'tipami' })
        if (result?.error)
          throw new Error()
      }
      else if (action === 'place' && res.body.data.trackingToken) {
        await refreshPlacedGroup(owner, code)
        if (valid() && await owner.current())
          await craft.navigation.open('/track?code=' + encodeURIComponent(res.body.data.trackingToken))
      }
    }
    catch {
      if (valid())
        groupError.set(copy.t('group_order.failed'))
    }
    finally {
      if (valid()) {
        checkedShare = ''
        groupBusy.set(false)
        void refreshGroup()
      }
    }
  }

  async function refreshPlacedGroup(owner: NativeCheckout, code: string) {
    const result = await fetchGroup(owner, code)
    if (active() && checkout() === owner && group()?.code === code && result.ok && result.body?.data?.status === 'ordered')
      acceptGroup(result.body.data)
  }

  function rememberGroup(membership: NativeGroupMembership | null) {
    void checkout().saveGroup(membership).catch(() => {})
  }

  /** Put the group's copy of my lines in the basket, when it differs from what is there. */
  function adoptGroup(current: GroupView) {
    const theirs = JSON.stringify(groupWire(myGroupLines(current)))
    if (theirs === JSON.stringify(groupWire(cart())))
      return
    groupLastSent = theirs
    const lines = basketFromGroup(myGroupLines(current))
    cart.set(lines)
    void checkout().saveBasket(lines, [], current.business.currency).catch(() => {})
  }

  /**
   * Take the server's word for the group. My own lines are adopted only when
   * nothing of mine is on its way there, so a poll landing between a tap and its
   * save cannot put back the dish that was just taken out.
   */
  function acceptGroup(next: GroupView, remembered = false) {
    const wasJoined = page.groupJoined() || remembered
    if (next.myName)
      groupMyName = next.myName
    group.set(withMemberKeys({ ...next, myName: next.myName || groupMyName }, group()))
    if (next.split)
      void loadBill(next.code)
    else
      clearBill()
    if (!groupLive(next)) {
      stopGroupPoll()
      if (next.split)
        pollGroup()
      if (wasJoined && next.status === 'ordered') {
        cart.set([])
        void checkout().completeGroup(next.code).catch(() => {})
      }
      else if (wasJoined) {
        rememberGroup(null)
      }
      return
    }
    if (page.groupJoined() && !groupSaving() && !groupQueued)
      adoptGroup(next)
  }

  function fetchGroup(buyer: NativeCheckout, code: string, extraHeaders?: Record<string, string>) {
    return buyer.send(`/api/groups/${encodeURIComponent(code)}?business=${encodeURIComponent(slug)}`, 'GET', undefined, extraHeaders)
  }

  function groupRefreshSkipReason(assumingActive = false): GroupResumeSkipReason {
    if (!active())
      return 'not-active'
    if (!craft.navigation.isFocused())
      return 'not-focused'
    if (!assumingActive && craft.lifecycle.getState() !== 'active')
      return 'state-not-active'
    if (!groupLive(group()))
      return 'group-not-live'
    if (!page.checkoutReady())
      return 'not-ready'
    if (openingGroup)
      return 'opening'
    if (groupSaving())
      return 'saving'
    if (groupBusy())
      return 'busy'
    if (groupReadInFlight === groupRead)
      return 'in-flight'
    return 'none'
  }

  async function refreshGroup(trigger: GroupResumeTrigger = 'poll', refreshAt = Date.now(), assumingActive = false): Promise<void> {
    const code = group()?.code
    const skip = groupRefreshSkipReason(assumingActive)
    if (!code || skip !== 'none') {
      if (pendingGroupResume && trigger === 'lifecycle' && pendingGroupResume.skipReason === 'none')
        pendingGroupResume.skipReason = skip
      return
    }
    const resume = pendingGroupResume
    pendingGroupResume = null
    const extraHeaders = resume
      ? {
          [GROUP_RESUME_TRACE_HEADER]: encodeGroupResumeTrace({
            trigger,
            activeFocused: resume.activeFocused,
            activeState: resume.activeState,
            activeGroupLive: resume.activeGroupLive,
            skipReason: resume.skipReason,
            foregroundAt: resume.foregroundAt,
            refreshAt,
            dispatchAt: Date.now(),
          }),
        }
      : undefined
    const buyer = checkout()
    const membership = groupMembership
    const read = ++groupRead
    groupReadInFlight = read
    try {
      const res = await fetchGroup(buyer, code, extraHeaders)
      if (!groupIsVisible() || buyer !== checkout() || membership !== groupMembership || read !== groupRead)
        return
      if (res.status === 404) {
        leaveGroup()
        groupError.set(copy.t('group_order.missing'))
      }
      else if (res.ok && res.body?.data) {
        acceptGroup(res.body.data)
      }
    }
    catch {
      // Offline for a moment: the last answer stays on the screen.
    }
    finally {
      if (groupReadInFlight === read)
        groupReadInFlight = undefined
    }
  }

  function groupIsVisible(assumingActive = false): boolean {
    return active() && craft.navigation.isFocused() && (assumingActive || craft.lifecycle.getState() === 'active')
  }

  function stopGroupPoll() {
    groupRead++
    refreshGroupLater.cancel()
  }

  function watchGroup() {
    return groupLive(group()) || (group()?.split && !groupLive(group())
      && (!bill() || bill()?.diners.some(diner => diner.status === 'paid')))
  }

  function pollGroup(assumingActive = false) {
    if (groupIsVisible(assumingActive) && watchGroup())
      refreshGroupLater()
  }

  /** Ask what the others have added, while somebody is looking at this screen. */
  function refreshVisibleGroup(trigger: GroupResumeTrigger = 'poll', assumingActive = false) {
    const refreshAt = Date.now()
    if (!groupIsVisible(assumingActive) || !watchGroup()) {
      if (pendingGroupResume && trigger === 'lifecycle' && pendingGroupResume.skipReason === 'none')
        pendingGroupResume.skipReason = groupRefreshSkipReason(assumingActive)
      return
    }
    // A slow bill or card verification must be allowed to finish between polls.
    // Foreground refreshes and explicit actions can still supersede it.
    if (trigger === 'poll' && billReadInFlight === billRead) {
      pollGroup()
      return
    }
    const current = group()
    if (current?.split && !groupLive(current))
      void loadBill(current.code)
    else
      void refreshGroup(trigger, refreshAt, assumingActive)
    pollGroup(assumingActive)
  }

  /** The app came back to the foreground: read the group now, and say why if it cannot be. */
  function foreground() {
    checkedShare = ''
    pendingGroupResume = {
      foregroundAt: Date.now(),
      activeFocused: craft.navigation.isFocused(),
      activeState: normalizeLifecycleState(craft.lifecycle.getState()),
      activeGroupLive: groupLive(group()),
      skipReason: 'none',
    }
    refreshVisibleGroup('lifecycle', true)
  }

  /** The app went to the background: nobody is looking, so nothing is polled. */
  function background() {
    pendingGroupResume = null
    stopGroupPoll()
  }

  /**
   * Write my lines to the group, one request at a time. The newest basket wins:
   * a change made while one is on its way is sent after it, since each request
   * carries the whole basket.
   */
  async function saveGroupLines(lines: NativeBasketLine[]): Promise<void> {
    const current = group()
    if (!groupLive(current) || !current?.myName)
      return
    const body = JSON.stringify(groupWire(lines))
    if (groupSaving() || groupBusy()) {
      groupQueued = lines
      return
    }
    if (body === groupLastSent)
      return
    const buyer = checkout()
    const membership = groupMembership
    groupRead++
    groupSaving.set(true)
    groupLastSent = body
    try {
      const res = await buyer.send(`/api/groups/${encodeURIComponent(current.code)}/lines`, 'POST', { name: groupMyName, lines: groupWire(lines) })
      if (!active() || buyer !== checkout() || membership !== groupMembership)
        return
      groupSaving.set(false)
      if (res.ok && res.body?.data) {
        groupError.set('')
        acceptGroup(res.body.data)
        await saveQueuedGroupLines()
        return
      }
      // Refused: closed while they were choosing, or full. Say why, and show
      // what the group actually holds for them.
      groupQueued = null
      groupLastSent = ''
      groupError.set(res.body?.message || copy.t('group_order.failed'))
      await refreshGroup()
    }
    catch {
      if (!active() || buyer !== checkout() || membership !== groupMembership)
        return
      groupSaving.set(false)
      groupQueued = null
      groupLastSent = ''
      groupError.set(copy.t('group_order.failed'))
    }
  }

  function saveQueuedGroupLines() {
    const lines = groupQueued
    groupQueued = null
    if (lines)
      return saveGroupLines(lines)
  }

  /** Become a member: the basket on this screen is now my part of the group. */
  function enterGroup(name: string) {
    const current = group()
    if (!current)
      return
    groupMyName = name
    group.set({ ...current, myName: name })
    rememberGroup({ code: current.code, name })
    // What I had already picked before joining comes with me, once.
    if (!current.split && myGroupLines(current).length === 0 && cart().length > 0)
      void saveGroupLines(cart())
    else
      adoptGroup(current)
    pollGroup()
  }

  /** This screen stops being a group's. The basket is this buyer's own again. */
  function resetGroup() {
    // Ending this membership must leave a newer invitation free to finish.
    groupMembership++
    stopGroupPoll()
    groupMyName = ''
    groupLastSent = ''
    groupQueued = null
    groupSaving.set(false)
    groupBusy.set(false)
    clearBill()
    group.set(null)
    groupSheet.set('')
    groupName.set('')
    groupError.set('')
  }

  function leaveGroup() {
    resetGroup()
    rememberGroup(null)
  }

  function clearGroupLinkError() {
    retryGroupCode = ''
    groupLinkError.set('')
  }

  function invalidateGroupLink() {
    groupLinkRequest++
    openingGroup = false
    clearGroupLinkError()
  }

  function retryGroupLink() {
    if (retryGroupCode && !openingGroup && page.checkoutReady())
      void openGroup(retryGroupCode)
  }

  /**
   * Open the group a link or this buyer's last visit named. The server knows me
   * by my lines or as the host, and this device remembers the name it gave the
   * group. Failing both, the screen asks once.
   */
  async function openGroup(code: string, remembered?: NativeGroupMembership | null, loadHeaders?: Record<string, string>) {
    const buyer = checkout()
    const link = ++groupLinkRequest
    clearGroupLinkError()
    openingGroup = true
    groupRead++
    try {
      const [res, stored] = await Promise.all([
        fetchGroup(buyer, code, loadHeaders),
        remembered === undefined ? buyer.read().then(stored => stored.group) : remembered,
      ])
      if (!active() || buyer !== checkout() || link !== groupLinkRequest)
        return
      if (res.status === 404) {
        if (group()?.code === code || (!group() && stored?.code === code))
          leaveGroup()
        groupLinkError.set('missing')
        return
      }
      if (!res.ok || res.body?.data?.code !== code) {
        retryGroupCode = code
        groupLinkError.set('unavailable')
        return
      }
      const switching = group()?.code !== code
      if (switching)
        resetGroup()
      const current: GroupView = res.body.data
      acceptGroup(current, stored?.code === code)
      if (!groupLive(current))
        return
      const name = current.myName || (stored?.code === code ? stored.name : '')
      if (name)
        enterGroup(name)
      else {
        if (switching)
          rememberGroup(null)
        if (current.status === 'open')
          groupSheet.set('join')
      }
    }
    catch {
      // A later invitation or account change owns the screen now.
      if (active() && buyer === checkout() && link === groupLinkRequest) {
        retryGroupCode = code
        groupLinkError.set('unavailable')
      }
    }
    finally {
      if (link === groupLinkRequest)
        openingGroup = false
    }
  }

  /** The group button beside Delivery and Pickup: start one, or hand the link out again. */
  function openGroupStart() {
    if (groupLive(group())) {
      if (page.groupHost())
        void shareGroup()
      return
    }
    if (!page.canStartGroup())
      return
    groupError.set('')
    invalidateGroupLink()
    groupSheet.set('start')
    void craft.haptics?.selection?.()
  }

  function closeGroupSheet() {
    // A guest who closes the question without answering is not in the group.
    groupSheet.set('')
    groupError.set('')
  }

  async function startGroup() {
    const name = groupName().trim().slice(0, 40)
    if (groupBusy() || !page.checkoutReady())
      return
    if (!name) {
      groupError.set(copy.t('group_order.name_needed'))
      return
    }
    const buyer = checkout()
    const membership = groupMembership
    groupBusy.set(true)
    groupError.set('')
    try {
      const res = await buyer.send('/api/groups', 'POST', { businessSlug: slug, name })
      if (!active() || buyer !== checkout() || membership !== groupMembership)
        return
      if (!res.ok || !res.body?.data) {
        groupError.set(res.body?.message || copy.t('group_order.failed_start'))
        return
      }
      group.set(withMemberKeys({ ...res.body.data, myName: name }, null))
      enterGroup(name)
      groupSheet.set('')
      void craft.haptics?.notification?.('success')
      await shareGroup()
    }
    catch {
      if (active() && buyer === checkout() && membership === groupMembership)
        groupError.set(copy.t('group_order.failed_start'))
    }
    finally {
      if (active() && buyer === checkout() && membership === groupMembership) {
        groupBusy.set(false)
        void saveQueuedGroupLines()
      }
    }
  }

  function joinGroup() {
    const name = groupName().trim().slice(0, 40)
    if (!name) {
      groupError.set(copy.t('group_order.name_needed'))
      return
    }
    if (!groupLive(group()))
      return
    enterGroup(name)
    groupSheet.set('')
    groupError.set('')
  }

  /** The same link the web page shares: whoever opens it lands on this place, in this group. */
  function groupLink(): string {
    const current = group()
    return current
      ? page.api.origin + nativeLocalizedPath(`/places/${encodeURIComponent(slug)}`, copy.locale) + '?group=' + current.code
      : ''
  }

  async function shareGroup() {
    const current = group()
    if (!current)
      return
    const name = current.business?.name || page.placeName()
    try {
      await (craft as any).share?.share?.({
        title: copy.t('group_order.share_title', { name }),
        text: copy.t('group_order.share_text', { name }),
        url: groupLink(),
      })
    }
    catch {
      // Closing the share sheet without choosing is not an error.
    }
  }

  async function groupHostAction(path: string, body: Record<string, unknown>): Promise<void> {
    const current = group()
    if (!current?.isHost || page.groupUpdating())
      return
    const buyer = checkout()
    const membership = groupMembership
    groupRead++
    groupBusy.set(true)
    let refresh = false
    try {
      const res = await buyer.send(`/api/groups/${encodeURIComponent(current.code)}/${path}`, 'POST', body)
      if (!active() || buyer !== checkout() || membership !== groupMembership)
        return
      if (!res.ok || !res.body?.data) {
        groupError.set(res.body?.message || copy.t('group_order.failed'))
        refresh = true
        return
      }
      groupError.set('')
      acceptGroup(res.body.data)
      if (res.body.data.status === 'cancelled')
        leaveGroup()
    }
    catch {
      if (active() && buyer === checkout() && membership === groupMembership)
        groupError.set(copy.t('group_order.failed'))
    }
    finally {
      if (active() && buyer === checkout() && membership === groupMembership) {
        groupBusy.set(false)
        void saveQueuedGroupLines()
        if (refresh)
          void refreshGroup()
      }
    }
  }

  /** Stop taking additions before checking out, or take them again. */
  function toggleGroupLock() {
    void groupHostAction('status', { status: group()?.status === 'locked' ? 'open' : 'locked' })
  }

  /** Take somebody's line out. Only the person who started the group is offered this. */
  function removeGroupLine(lineId: number) {
    void groupHostAction(`lines/${Number(lineId)}/remove`, {})
  }

  /** Call the group off. My own lines stay in my basket, as an order of one. */
  function cancelGroup() {
    void groupHostAction('status', { status: 'cancelled' })
  }

  return {
    /** Whether an invitation is being opened right now. */
    opening: () => openingGroup,
    billAction,
    acceptGroup,
    refreshVisibleGroup,
    foreground,
    background,
    stopGroupPoll,
    saveGroupLines,
    resetGroup,
    clearGroupLinkError,
    invalidateGroupLink,
    retryGroupLink,
    openGroup,
    openGroupStart,
    closeGroupSheet,
    startGroup,
    joinGroup,
    shareGroup,
    toggleGroupLock,
    removeGroupLine,
    cancelGroup,
  }
}
