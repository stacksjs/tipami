import type { Translations } from '@stacksjs/i18n/client'
import type { NativeLanguageHost } from './native-language'
import de from '../../locales/de.yml'
import en from '../../locales/en.yml'
import nl from '../../locales/nl.yml'
import { nativeLanguage } from './native-language'

/** Every string the app can say, by language. */
export const nativeMessages = { en, de, nl } as Translations

/** One string, for code that runs outside a screen, such as the macOS menus. */
export function nativeText(host: NativeLanguageHost, key: string): string {
  const read = (language: string) => key.split('.').reduce<unknown>(
    (node, part) => node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
    nativeMessages[language],
  )
  const text = read(nativeLanguage(host)) ?? read('en')
  return typeof text === 'string' ? text : key
}
