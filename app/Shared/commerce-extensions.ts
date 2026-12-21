/**
 * Commerce helpers for dine-out reservations, multi-merchant carts, popular
 * modifier presets, visual modifier layouts and cross-sell rails, shared by
 * the server, the web storefront and the native app.
 *
 * Most are `@stacksjs/commerce`'s own (`reservations`, `multi-cart`,
 * `modifiers`), re-exported. The few defined here differ from the framework's
 * on purpose:
 * - `generateReservationSlots` / `validateReservationRequest` clamp a party
 *   size into 1-20 instead of answering nothing for one outside it.
 * - `summarizeMerchantCarts` keeps a basket whose order is still being
 *   confirmed (`attemptPending`), whatever its age or contents, and carries
 *   its fulfilment.
 * - `rankPopularModifierPresets` takes the count formatter, so the label is
 *   translated.
 * - `filterUpcomingReservations` keeps a reservation with no date yet.
 * Moving those into the framework needs a Stacks release; until then they
 * live here.
 */

import type { CatalogItem } from '@stacksjs/commerce/modifiers'
import type { PopularModifierPreset } from '@stacksjs/commerce/modifiers'
import { formatPopularPresetCount, toggleModifierChoice } from '@stacksjs/commerce/modifiers'
import { summarizeCartLines } from '@stacksjs/commerce/multi-cart'
import { formatReservationTime } from '@stacksjs/commerce/reservations'

// The framework's own, re-exported so the app keeps one import path for its
// commerce helpers. The functions below this list differ from the framework's
// on purpose; each says how.
export { applyModifierPreset, classifyModifierGroupLayout, formatPopularPresetCount, modifierGroupProgress, selectCrossSellGroups } from '@stacksjs/commerce/modifiers'
export type { CrossSellGroups, ModifierGroupLayout, ModifierGroupProgress, PopularModifierPreset } from '@stacksjs/commerce/modifiers'
export { formatStoreNextAvailable, summarizeCartLines, totalCartItemCount } from '@stacksjs/commerce/multi-cart'
export { buildReservationQuery, evaluateReservationCashback, formatReservationTime, parseReservationQuery } from '@stacksjs/commerce/reservations'
export type { ReservationCashbackOffer, ReservationLinkState } from '@stacksjs/commerce/reservations'

interface DishOptionGroup {
  min: number
  max: number
  allowsQuantity?: boolean
}

export function repeatableOptions(group: DishOptionGroup): boolean {
  return group.allowsQuantity === true && group.max > 1
}

export function optionCount(chosen: readonly number[] | undefined, id: number): number {
  return chosen?.filter(value => value === id).length ?? 0
}

/** Compare whole configurations regardless of tap order, retaining repeated portions. */
export function matchesPreset(choices: Record<number, number[]>, preset: Pick<PopularModifierPreset, 'choices'>): boolean {
  const groups = Object.entries(preset.choices)
  if (!groups.length || Object.entries(choices).some(([id, ids]) => ids.length && !preset.choices[Number(id)]))
    return false
  return groups.every(([id, ids]) => {
    const current = [...(choices[Number(id)] ?? [])].sort((a, b) => a - b)
    const target = [...ids].sort((a, b) => a - b)
    return current.length === target.length && current.every((value, index) => value === target[index])
  })
}

/** Count by option ID so two different groups can use the same label. */
export function optionSummary(line: { labels: string[], modifierIds?: number[] }): string {
  const ids = line.modifierIds ?? []
  if (ids.length < 2 || ids.length !== line.labels.length)
    return line.labels.join(', ')

  const entries = new Map<number, { name: string, count: number }>()
  ids.forEach((id, index) => {
    const entry = entries.get(id)
    if (entry)
      entry.count++
    else
      entries.set(id, { name: line.labels[index]!, count: 1 })
  })
  return Array.from(entries.values(), ({ name, count }) => count > 1 ? `${count}× ${name}` : name).join(', ')
}

export function basketLineName(line: { name: string, labels: string[], modifierIds?: number[], notes?: string }, diner?: string): string {
  return [diner, line.name, optionSummary(line), line.notes?.trim()].filter(Boolean).join(' · ')
}

/** A repeatable choice takes one slot per portion. The minimum applies when adding the dish. */
export function toggledChoices(group: DishOptionGroup, chosen: number[], optionId: number, step?: 1 | -1): number[] | null {
  if (!repeatableOptions(group))
    return toggleModifierChoice(group, chosen, optionId)
  if (step === -1) {
    const index = chosen.lastIndexOf(optionId)
    return index < 0 ? null : chosen.toSpliced(index, 1)
  }
  return chosen.length < group.max ? [...chosen, optionId] : null
}

export interface ReservationSlot {
  time: string
  label: string
  seatsAvailable: number
  cashbackPercent: number
}

export interface ReservationSlotInput {
  date: string
  partySize: number
  openMinute?: number
  closeMinute?: number
  stepMinutes?: number
  nowMinute?: number | null
  cashbackPercent?: number
  slotCapacity?: number
  bookedByTime?: Record<string, number>
  use24Hour?: boolean
}

export interface ReservationRequestInput {
  guestName: string
  partySize: number
  date: string
  time: string
  guestPhone?: string
  notes?: string
}

export type ReservationValidationResult =
  | {
    ok: true
    guestName: string
    partySize: number
    date: string
    time: string
    guestPhone: string
    notes: string
  }
  | {
    ok: false
    reason: string
  }

export function generateReservationSlots(input: ReservationSlotInput): ReservationSlot[] {
  const partySize = Math.max(1, Math.min(20, Math.round(Number(input.partySize) || 2)))
  const openMinute = Math.max(0, Math.min(23 * 60, Math.round(input.openMinute ?? 11 * 60 + 30)))
  const closeMinute = Math.max(openMinute + 30, Math.min(24 * 60, Math.round(input.closeMinute ?? 21 * 60 + 30)))
  const step = Math.max(15, Math.min(60, Math.round(input.stepMinutes ?? 30)))
  const capacity = Math.max(partySize, Math.round(input.slotCapacity ?? 18))
  const cashbackPercent = Math.max(0, Math.min(50, Math.round(Number(input.cashbackPercent ?? 0))))
  const booked = input.bookedByTime ?? {}
  const minAllowedMinute = typeof input.nowMinute === 'number' && Number.isFinite(input.nowMinute)
    ? input.nowMinute + 30
    : -1

  const slots: ReservationSlot[] = []
  const lastSeating = Math.max(openMinute, closeMinute - 30)
  for (let m = openMinute; m <= lastSeating; m += step) {
    if (minAllowedMinute >= 0 && m < minAllowedMinute)
      continue
    const { time, label } = formatReservationTime(m, input.use24Hour)
    const used = Math.max(0, Number(booked[time] ?? 0))
    const remaining = Math.max(0, capacity - used)
    if (remaining >= partySize) {
      slots.push({ time, label, seatsAvailable: remaining, cashbackPercent })
    }
  }
  return slots
}

export function validateReservationRequest(input: ReservationRequestInput): ReservationValidationResult {
  const guestName = String(input.guestName ?? '').trim().slice(0, 80)
  if (guestName.length < 2)
    return { ok: false, reason: 'Enter a guest name for the reservation.' }

  const partySize = Math.round(Number(input.partySize))
  if (!Number.isFinite(partySize) || partySize < 1 || partySize > 20)
    return { ok: false, reason: 'Party size must be between 1 and 20 guests.' }

  const date = String(input.date ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return { ok: false, reason: 'Choose a valid reservation date.' }

  const time = String(input.time ?? '').trim()
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    return { ok: false, reason: 'Choose a valid reservation time.' }

  const rawPhone = String(input.guestPhone ?? '').trim().slice(0, 32)
  const guestPhone = /^\+?[\d\s().-]{6,31}$/.test(rawPhone) ? rawPhone : ''
  const notes = String(input.notes ?? '').trim().slice(0, 300)

  return { ok: true, guestName, partySize, date, time, guestPhone, notes }
}

export interface MerchantCartLine {
  productId: number
  name?: string
  quantity: number
  unitCents: number
  modifierDeltaCents?: number
}

export function hasPendingPlacement(cart: { attemptPending?: unknown, placementKey?: unknown } | null): boolean {
  return cart?.attemptPending === true && typeof cart.placementKey === 'string' && cart.placementKey.length > 0
}

export interface MerchantCartSnapshot {
  fulfilment?: 'delivery' | 'pickup'
  attemptPending?: boolean
  slug: string
  businessName?: string
  photo?: string
  currency?: string
  savedAt: number
  lines: MerchantCartLine[]
}

export interface MerchantCartSummary {
  fulfilment?: 'delivery' | 'pickup'
  attemptPending: boolean
  slug: string
  businessName: string
  photo: string
  currency: string
  savedAt: number
  itemCount: number
  subtotalCents: number
  lineSummary: string
}

const DEFAULT_CART_MAX_AGE_MS = 24 * 60 * 60 * 1000

export function summarizeMerchantCarts(
  carts: MerchantCartSnapshot[],
  options: { nowMs?: number, maxAgeMs?: number } = {},
): MerchantCartSummary[] {
  const now = options.nowMs ?? Date.now()
  const maxAge = options.maxAgeMs ?? DEFAULT_CART_MAX_AGE_MS
  const summaries: MerchantCartSummary[] = []

  for (const cart of carts) {
    const slug = String(cart.slug ?? '').trim()
    if (!slug)
      continue
    const savedAt = Number(cart.savedAt ?? 0)
    if (!cart.attemptPending && maxAge > 0 && savedAt > 0 && now - savedAt > maxAge)
      continue

    const lines = Array.isArray(cart.lines) ? cart.lines : []
    let itemCount = 0
    let subtotalCents = 0
    for (const line of lines) {
      const qty = Math.max(0, Math.round(Number(line?.quantity ?? 0)))
      if (qty <= 0)
        continue
      const unit = Math.max(0, Math.round(Number(line?.unitCents ?? 0)))
      const delta = Math.round(Number(line?.modifierDeltaCents ?? 0))
      itemCount += qty
      subtotalCents += Math.max(0, unit + delta) * qty
    }
    if (!cart.attemptPending && itemCount <= 0)
      continue

    summaries.push({
      slug,
      fulfilment: cart.fulfilment,
      attemptPending: Boolean(cart.attemptPending),
      businessName: String(cart.businessName ?? '').trim() || slug,
      photo: String(cart.photo ?? ''),
      currency: String(cart.currency ?? 'usd'),
      savedAt,
      itemCount,
      subtotalCents,
      lineSummary: summarizeCartLines(lines),
    })
  }

  return summaries.sort((a, b) => b.savedAt - a.savedAt || a.slug.localeCompare(b.slug))
}

export function rankPopularModifierPresets(
  item: Pick<CatalogItem, 'groups'>,
  historicalModifierSets: Array<{ modifierIds: number[], count?: number }>,
  maxPresets = 3,
  formatCount: (count: number) => string = formatPopularPresetCount,
): PopularModifierPreset[] {
  const groups = item.groups ?? []
  if (groups.length === 0)
    return []

  const optionById = new Map<number, { groupId: number, name: string }>()
  for (const group of groups) {
    for (const option of group.options)
      optionById.set(option.id, { groupId: group.id, name: option.name })
  }

  const buckets = new Map<string, { ids: number[], count: number }>()
  for (const entry of historicalModifierSets) {
    const validIds = [...new Set((entry.modifierIds ?? []).filter(id => optionById.has(id)))].sort((a, b) => a - b)
    if (validIds.length === 0)
      continue
    const key = validIds.join(',')
    const add = Math.max(1, Math.round(Number(entry.count ?? 1)))
    const current = buckets.get(key)
    if (current)
      current.count += add
    else
      buckets.set(key, { ids: validIds, count: add })
  }

  const ranked = [...buckets.values()]
    .sort((a, b) => b.count - a.count || a.ids.length - b.ids.length)
    .slice(0, Math.max(1, maxPresets))

  return ranked.map((bucket, idx) => {
    const choices: Record<number, number[]> = {}
    for (const group of groups)
      choices[group.id] = []
    const names: string[] = []
    for (const id of bucket.ids) {
      const info = optionById.get(id)
      if (!info)
        continue
      choices[info.groupId] = [...(choices[info.groupId] ?? []), id]
      names.push(info.name)
    }
    return {
      rank: idx + 1,
      orderCount: bucket.count,
      countLabel: formatCount(bucket.count),
      summary: names.slice(0, 3).join(', '),
      choices,
    }
  })
}

export function filterUpcomingReservations<T extends { status?: string, reservedDate?: string }>(
  reservations: readonly T[],
  todayIso?: string,
): T[] {
  const cutoff = (todayIso ?? new Date().toISOString().slice(0, 10)).slice(0, 10)
  return reservations.filter((r) => {
    const status = String(r.status ?? '').toLowerCase()
    if (status === 'cancelled' || status === 'canceled' || status === 'completed' || status === 'no_show')
      return false
    const date = String(r.reservedDate ?? '').slice(0, 10)
    return !date || date >= cutoff
  })
}
