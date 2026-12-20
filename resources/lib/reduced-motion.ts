/**
 * Whether the reader asked the system for less motion. Read at the moment of
 * use, so a setting changed while the page is open is honoured.
 */
export function prefersReducedMotion(): boolean {
  return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

/**
 * The scroll behaviour to pass to scrollIntoView or scrollTo: smooth, unless
 * the reader asked for less motion, in which case the page jumps.
 */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth'
}
