import type { DineBill, DineSplit } from '../../app/Actions/Dine/bill'
import type { dinePaymentStatus } from '../../app/Actions/Dine/billing'
import type { TableSession } from '../../app/Actions/Dine/tables'
import { say } from './i18n'
import { localPath } from './local-path'
import { apiGet, money, send } from './session'

interface Signal<T> {
  (): T
  set: (value: T) => void
}

export type { DineBill, DineSplit }

/** `joinSecret` is this tab's secret as the caller now holds it; null on a receipt read by reference. */
export type DineSession = TableSession & { bill: DineBill | null, testCheckout: boolean, joinSecret: string | null }
export type DineReceipt = Awaited<ReturnType<typeof dinePaymentStatus>>

interface TableSignals {
  session: Signal<DineSession | null>
  bill: Signal<DineBill | null>
  receipt: Signal<DineReceipt>
  receiptReference: Signal<string>
  splitMode: Signal<DineSplit['mode']>
  diners: Signal<number>
  assignments: Signal<Record<number, number>>
  retryLoad: Signal<boolean>
  loading: Signal<boolean>
  token: Signal<string>
  billError: Signal<string>
  busy: Signal<boolean>
  inviteCopied: Signal<boolean>
}

// Both URLs register a route setup so the table loads on in-app navigation.
export function createTableSession(state: <T>(initial: T) => Signal<T>, focusBill: () => void) {
  const signals: TableSignals = {
    session: state<DineSession | null>(null),
    bill: state<DineBill | null>(null),
    receipt: state<DineReceipt>(null),
    receiptReference: state(''),
    splitMode: state<DineSplit['mode']>('single_payer'),
    diners: state(2),
    assignments: state<Record<number, number>>({}),
    retryLoad: state(false),
    loading: state(true),
    token: state(''),
    billError: state(''),
    busy: state(false),
    inviteCopied: state(false),
  }
  const { session, bill, receipt, receiptReference, splitMode, diners, assignments, retryLoad, loading, token, billError, busy, inviteCopied } = signals

  /**
   * How the rest of the party joins: the printed code only opens a tab, so the
   * first scanner shares this link (the secret rides in the fragment, which
   * never reaches a server log). See `app/Actions/Dine/tables.ts`.
   */
  function inviteLink(): string {
    const secret = session()?.joinSecret
    const code = token()
    if (!secret || !code)
      return ''
    return `${location.origin}${location.pathname.replace(/\/t(?:\/.*)?$/, '')}/t/${encodeURIComponent(code)}#join=${encodeURIComponent(secret)}`
  }

  async function copyInvite(): Promise<void> {
    try {
      await globalThis.navigator.clipboard.writeText(inviteLink())
      inviteCopied.set(true)
    }
    catch {
      // No clipboard here: the link is on the screen to be selected by hand.
      inviteCopied.set(false)
    }
  }

  function menuLink(): string {
    const current = session()
    return localPath(current ? `/places/${current.business.slug}?table=${encodeURIComponent(token())}&tab=${current.tab.id}` : '/discover')
  }

  const currency = () => bill()?.currency ?? receipt()?.bill.currency ?? session()?.business.currency ?? 'usd'
  const numberedRounds = () => session()?.rounds.map((round, index) => ({ ...round, number: index + 1 })) ?? []
  const orderedItems = () => numberedRounds().flatMap(round => round.items)
  const seatOptions = () => Array.from({ length: diners() }, (_, index) => index + 1)
  const due = () => bill()?.dueCents ?? 0
  const served = () => Boolean(session()?.rounds.length && session()!.rounds.every(round => round.status === 'DELIVERED'))
  const itemsForShare = (share: DineBill['shares'][number]) => orderedItems().filter(item => share.itemIds.includes(item.id))

  function assignItem(itemId: number, diner: number): void {
    assignments.set({ ...assignments(), [itemId]: diner })
  }

  function changeDiners(count: number): void {
    diners.set(Math.max(2, Math.min(40, count || 2)))
  }

  function reportError(reason: unknown): void {
    retryLoad.set(reason === 'provider_unavailable' && !receipt() && !session())
    billError.set(say(`table.error_${reason}`, say('table.bill_error', 'That bill could not be loaded. Try again.')))
  }

  async function refreshReceipt(signal?: AbortSignal): Promise<void> {
    if (!receiptReference() || busy())
      return
    busy.set(true)
    billError.set('')
    try {
      const reference = receiptReference()
      for (let attempt = 0; attempt < 8 && receiptReference() === reference; attempt++) {
        const response = await apiGet(`/api/dine-checkout/${encodeURIComponent(reference)}`, 'no-store', signal)
        if (signal?.aborted || receiptReference() !== reference)
          return
        if (!response.ok) {
          if ([401, 403, 404].includes(response.status)) {
            receipt.set(null)
            reportError('share_unavailable')
          }
          else {
            reportError('provider_unavailable')
          }
          return
        }
        const { data } = await response.json()
        if (signal?.aborted || receiptReference() !== reference)
          return
        receipt.set(data)
        if (data.status !== 'pending')
          break
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
    }
    catch {
      if (!signal?.aborted)
        reportError('provider_unavailable')
    }
    finally {
      busy.set(false)
    }
  }

  async function load(): Promise<void> {
    if (busy())
      return
    retryLoad.set(false)
    billError.set('')
    const { pathname, search, hash } = location
    const parameters = new URLSearchParams(search)
    // An invite: take the secret off the address so it is not shared by accident.
    const invited = new URLSearchParams(hash.replace(/^#/, '')).get('join') ?? ''
    if (invited)
      history.replaceState(history.state, '', `${pathname}${search}`)
    const reference = parameters.get('checkout') ?? parameters.get('checkoutAttempt') ?? ''
    const code = pathname.match(/^(?:\/[a-z]{2})?\/t\/([a-z0-9]+)\/?$/i)?.[1] ?? parameters.get('code') ?? ''
    token.set(code)
    receiptReference.set(reference)

    try {
      if (reference)
        await refreshReceipt()
      else if (code) {
        busy.set(true)
        const billReference = parameters.get('bill')
        const query = billReference === null ? '' : `?bill=${encodeURIComponent(billReference)}`
        const response = await fetch(`/api/table-sessions/${encodeURIComponent(code)}${query}`, {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: invited ? { 'X-Tab-Secret': invited } : {},
        })
        if (response.ok) {
          const { data } = await response.json()
          session.set(data)
          bill.set(data.bill)
          if (loading())
            changeDiners(data.table.seats)
        }
        else if (response.status === 403) {
          session.set(null)
          bill.set(null)
          reportError('tab_private')
        }
        else if (response.status === 404) {
          session.set(null)
          bill.set(null)
        }
        else {
          reportError('provider_unavailable')
        }
      }
    }
    catch {
      reportError('provider_unavailable')
    }
    finally {
      busy.set(false)
      loading.set(false)
    }
  }

  async function prepareBill(): Promise<void> {
    const current = session()
    if (!current || busy())
      return

    billError.set('')
    const mode = splitMode()
    let split: DineSplit = { mode: 'single_payer' }
    if (mode === 'even')
      split = { mode, diners: diners() }
    if (mode === 'by_item') {
      const picks = orderedItems().map(item => ({ itemId: item.id, diner: assignments()[item.id] ?? 0 }))
      if (picks.some(pick => pick.diner < 1 || pick.diner > diners())) {
        reportError('unassigned_items')
        return
      }
      split = { mode, diners: diners(), assignments: picks }
    }

    busy.set(true)
    try {
      const response = await send(`/api/tabs/${current.tab.id}/bill`, { tableCode: token(), split })
      const { data, code } = await response.json()
      if (response.ok)
        bill.set(data)
      else
        reportError(code)
    }
    catch {
      reportError('provider_unavailable')
    }
    finally {
      busy.set(false)
    }
  }

  async function refreshBill(): Promise<void> {
    const current = bill()
    if (!current)
      return
    try {
      const response = await send(`/api/tabs/${current.tabId}/bill/status`, { tableCode: token(), reference: current.reference })
      const { data, code } = await response.json()
      if (response.ok)
        bill.set(data)
      else
        reportError(code)
    }
    catch {
      reportError('provider_unavailable')
    }
  }

  async function pay(number: number): Promise<void> {
    const current = bill()
    if (!current || busy())
      return
    busy.set(true)
    billError.set('')
    try {
      const response = await send(`/api/tabs/${current.tabId}/shares/${number}/checkout`, { tableCode: token() })
      const { data, code } = await response.json()
      if (!response.ok) {
        if (code === 'share_paid' || code === 'share_closed' || code === 'payment_pending')
          await refreshBill()
        reportError(code)
        return
      }
      const checkout = new URL(data.checkoutUrl)
      if (checkout.origin !== 'https://checkout.stripe.com')
        throw new Error('Invalid Stripe checkout URL')
      location.assign(checkout.href)
    }
    catch {
      reportError('provider_unavailable')
    }
    finally {
      busy.set(false)
    }
  }

  async function prepare() {
    await prepareBill()
    if (bill())
      focusBill()
  }

  function receiptBalance() {
    const current = receipt()?.bill
    return current ? current.dueCents : null
  }

  function awaitingOtherDiners() {
    const current = receipt()
    return current?.status === 'paid' && current.bill.dueCents > 0
  }

  function eachSharePreview() {
    const total = session()?.tab.totalCents ?? 0
    const count = Math.max(1, diners())
    return say('user_stories.table_split_each_preview', 'About {amount} per person')
      .replace('{amount}', money(Math.round(total / count), currency()))
  }

  function assignedProgressLabel() {
    const items = orderedItems()
    const current = assignments()
    const assigned = items.filter(item => Boolean(current[item.id])).length
    return say('user_stories.table_split_assigned_progress', 'Assigned {assigned} of {total} items')
      .replace('{assigned}', String(assigned))
      .replace('{total}', String(items.length))
  }

  return { ...signals, prepare, awaitingOtherDiners, receiptBalance, load, refreshBill, pay, refreshReceipt, menuLink, inviteLink, copyInvite, say, currency, numberedRounds, orderedItems, seatOptions, due, served, itemsForShare, assignItem, changeDiners, eachSharePreview, assignedProgressLabel }
}
