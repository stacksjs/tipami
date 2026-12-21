/**
 * The header search's suggestions request. The header imports this module
 * with `import()` the first time someone types a query, so stx serves it as a
 * file of its own rather than in every page's bundle. That holds only while
 * it imports no runtime module the page also uses (stx keeps a module shared
 * with the page's bundle in that bundle), which is why the request function
 * is passed in rather than imported.
 */
import type { TypeaheadResult } from '../../app/Actions/Social/typeahead'

/** The header's own `apiGet`: it adds the session and native host headers. */
export type TypeaheadGet = (url: string, cache: RequestCache, signal: AbortSignal) => Promise<Response>

function listOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : []
}

/**
 * Places, dishes, lists and tasters matching `term`, within `region` when
 * one is chosen. Null when the request failed or was aborted, so a stale or
 * failed answer never replaces what the popover shows.
 */
export async function fetchTypeahead(get: TypeaheadGet, term: string, region: string, signal: AbortSignal): Promise<TypeaheadResult | null> {
  const params = new URLSearchParams({ q: term })
  if (region)
    params.set('region', region)
  try {
    const response = await get(`/api/search/typeahead?${params.toString()}`, 'no-store', signal)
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
