import site from '../../config/site'

/**
 * Where a language lives in the URL, from the one list of languages the site
 * speaks (`config/site.ts`). The default language keeps the bare paths and
 * every other one is a prefix: `/discover`, `/de/discover`, `/nl/discover`.
 *
 * Server views and client scripts both import this, so adding a language is
 * a change to the config and nothing else, instead of a hunt for every
 * `locale === 'en' ? '' : ...` and `/^\/(de|nl)/` in the app.
 */

export const SITE_LOCALES: readonly string[] = site.i18n.locales
export const DEFAULT_LOCALE: string = site.i18n.defaultLocale

const PREFIXED = SITE_LOCALES.filter(locale => locale !== DEFAULT_LOCALE)
const pattern = (locales: readonly string[]) => locales.map(locale => locale.replace(/[^a-z-]/gi, '')).join('|')
const PREFIX_PATTERN = new RegExp(`^/(${pattern(PREFIXED)})(?:/|$)`)
// Any language segment, the default one too: `/en/` is a valid address for an English page.
const ANY_PREFIX = new RegExp(`^/(?:${pattern(SITE_LOCALES)})(?=/|$|[?#])`, 'i')

/** `/de` for German, nothing for the default language or one the site does not speak. */
export function localePrefixFor(locale: string | null | undefined): string {
  return locale && locale !== DEFAULT_LOCALE && PREFIXED.includes(locale) ? `/${locale}` : ''
}

/** The prefixed language a path is in, `de` for `/de/track`, or null for a default-language path. */
export function localeFromPath(pathname: string | null | undefined): string | null {
  return PREFIX_PATTERN.exec(pathname ?? '')?.[1] ?? null
}

/** The prefix a path already carries: `/de` for `/de/track`, nothing for `/track`. */
export function pathLocalePrefix(pathname: string | null | undefined): string {
  return localePrefixFor(localeFromPath(pathname))
}

/** A path without its language segment: `/de/orders` and `/en/orders` both become `/orders`. */
export function stripLocalePrefix(pathname: string): string {
  return pathname.replace(ANY_PREFIX, '') || '/'
}
