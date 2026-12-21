/**
 * The header search's suggestions request. The header imports this module
 * with `import()` the first time someone types a query, so stx serves it as a
 * file of its own rather than in every page's bundle. Its imports that the
 * page's bundle already carries (the session's `apiGet`) are read from that
 * bundle, one instance, not bundled again.
 */
import type { TypeaheadResult } from '../../app/Actions/Social/typeahead'
import { apiGet } from '../functions/session'

function listOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : []
}

/**
 * Places, dishes, lists and tasters matching `term`, within `region` when
 * one is chosen. Null when the request failed or was aborted, so a stale or
 * failed answer never replaces what the popover shows.
 */
export async function fetchTypeahead(term: string, region: string, signal: AbortSignal): Promise<TypeaheadResult | null> {
  const params = new URLSearchParams({ q: term })
  if (region)
    params.set('region', region)
  try {
    const response = await apiGet(`/api/search/typeahead?${params.toString()}`, 'no-store', signal)
    if (signal.aborted || !response.ok)
      return null
    const payload = await response.json().catch(() => ({}))
    if (signal.aborted)
      return null
    const data = payload?.data || {}
    return {
      places: listOf(data.places),
      dishes: listOf(data.dishes),
      lists: listOf(data.lists),
      tasters: listOf(data.tasters),
    }
  }
  catch {
    return null
  }
}
