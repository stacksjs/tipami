/** Shared storefront exports. Tipami owns display labels and recovery keys. */
import type { PopularModifierPreset } from '@stacksjs/commerce/modifiers'
import { filterUpcomingReservations as upcoming } from '@stacksjs/commerce/reservations'

export { stepModifierChoice as toggledChoices } from '@stacksjs/commerce/modifiers'
export { summarizeMerchantCarts } from '@stacksjs/commerce/multi-cart'
export type { MerchantCartLine, MerchantCartSnapshot, MerchantCartSummary } from '@stacksjs/commerce/multi-cart'
export { generateReservationSlots, validateReservationRequest } from '@stacksjs/commerce/reservations'
export type { ReservationRequestInput, ReservationSlot, ReservationSlotInput, ReservationValidationResult } from '@stacksjs/commerce/reservations'
export { isCalendarDate } from '@stacksjs/datetime/calendar'
export { applyModifierPreset, classifyModifierGroupLayout, formatPopularPresetCount, modifierGroupProgress, rankPopularModifierPresets, selectCrossSellGroups } from '@stacksjs/commerce/modifiers'
export type { CrossSellGroups, ModifierGroupLayout, ModifierGroupProgress, PopularModifierPreset } from '@stacksjs/commerce/modifiers'
export { formatStoreNextAvailable, summarizeCartLines, totalCartItemCount } from '@stacksjs/commerce/multi-cart'
export { buildReservationQuery, formatReservationTime, parseReservationQuery } from '@stacksjs/commerce/reservations'
export type { ReservationLinkState } from '@stacksjs/commerce/reservations'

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

export function hasPendingPlacement(cart: { attemptPending?: unknown, placementKey?: unknown } | null): boolean {
  return cart?.attemptPending === true && typeof cart.placementKey === 'string' && cart.placementKey.length > 0
}

export function filterUpcomingReservations<T extends { status?: string, reservedDate?: string, timeZone?: string }>(
  reservations: readonly T[],
  todayIso?: string,
  now = new Date(),
): T[] {
  return upcoming(reservations, todayIso, {
    now,
    keepUndated: true,
    active: row => ['pending', 'confirmed'].includes(String(row.status ?? 'confirmed').toLowerCase()),
  })
}
