import { createI18n, type Translations } from '@stacksjs/i18n/client'
import de from '../../../locales/de.yml'
import en from '../../../locales/en.yml'
import nl from '../../../locales/nl.yml'

/** The languages every localized acceptance flow runs in. */
export const acceptanceLocales = ['en', 'de', 'nl'] as const
export type AcceptanceLocale = typeof acceptanceLocales[number]

/** The app's own translations, so a flow finds a control by what it says in that language. */
export function acceptanceCopy(locale: AcceptanceLocale) {
  return createI18n({ locale, messages: { en, de, nl } as Translations })
}
