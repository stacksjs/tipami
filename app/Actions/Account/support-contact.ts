import { config } from '@stacksjs/config'

/**
 * Where a customer writes when something needs a person.
 *
 * Read from `config/app.ts` (`supportEmail`, set by `SUPPORT_EMAIL`), so the
 * address a page offers is the operator's support mailbox and never somebody's
 * personal inbox written into a template.
 */
export const DEFAULT_SUPPORT_EMAIL = 'support@tipami.org'

export function supportEmail(): string {
  const configured = String(config.app?.supportEmail ?? '').trim()
  return configured || DEFAULT_SUPPORT_EMAIL
}

/** A `mailto:` link to support, with the subject already translated by the caller. */
export function supportMailto(subject: string): string {
  const address = supportEmail()
  return subject ? `mailto:${address}?subject=${encodeURIComponent(subject)}` : `mailto:${address}`
}
