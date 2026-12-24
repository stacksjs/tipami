import { localePrefixFor, stripLocalePrefix } from '../../app/Shared/locale-path'
import { pageLocale } from './i18n'

/**
 * Links a script builds, in the language of the page they are on.
 *
 * The server rewrites the addresses written into the markup, and cannot see
 * one a script puts together (`:href="..."`, `navigate(...)`) or one the API
 * sent. Those go through `localPath`, or a German reader lands on the English
 * page.
 */

/** `/de` on a German page, nothing on an English one. */
export function localePrefix(): string {
  return localePrefixFor(pageLocale())
}

/**
 * A page of this site in the reader's language: `/track?code=1` is
 * `/de/track?code=1` on a German page. A path that names a language already is
 * given this page's; a full address, a fragment or nothing at all comes back
 * as it is.
 */
export function localPath(path: string): string {
  if (!/^\/(?!\/)/.test(path))
    return path
  const bare = stripLocalePrefix(path)
  return `${localePrefix()}${bare.startsWith('/') ? bare : `/${bare}`}`
}
