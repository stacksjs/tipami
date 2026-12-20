/**
 * The address of the page as a path and query, without the fragment, from
 * stx's `useRoute()`: what a `?next=` link or a "same page?" check needs.
 */
export function pathWithQuery(route: { path: string, query: Record<string, string> }): string {
  const query = new URLSearchParams(route.query).toString()
  return query ? `${route.path}?${query}` : route.path
}
