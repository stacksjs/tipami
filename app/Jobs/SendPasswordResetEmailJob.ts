import type { PasswordResetDelivery } from '@stacksjs/auth'
import { passwordResets } from '@stacksjs/auth'
import { mail } from '@stacksjs/email'
import { Job } from '@stacksjs/queue'
import { translateFor } from '../Actions/Locale/translate'
import { escapeHtml, isDeliverableEmail } from '../Actions/Notify/email'
import { localePrefixFor } from '../Shared/locale-path'

interface PasswordResetPayload {
  email: string
  /** The language the person asked in. */
  locale?: string
}

/** The link, on the page in the reader's language. The credential stays in the fragment, which no server is sent. */
function localizedLink(delivery: PasswordResetDelivery, locale: string): string {
  const url = new URL(delivery.url)
  url.pathname = `${localePrefixFor(locale)}${url.pathname}`
  return url.href
}

async function deliver(delivery: PasswordResetDelivery, locale: string): Promise<void> {
  const minutes = Math.max(1, Math.round((delivery.expiresAt.getTime() - Date.now()) / 60_000))
  const say = (key: string) => translateFor(`password_reset.${key}`, locale, { minutes })
  const link = localizedLink(delivery, locale)

  await mail.sendOrFail({
    tag: 'transactional',
    to: delivery.email,
    subject: say('mail_subject'),
    text: `${say('mail_intro')}\n\n${link}\n\n${say('mail_expires')}\n\n${say('mail_ignore')}`,
    html: `<p>${escapeHtml(say('mail_intro'))}</p><p><a href="${escapeHtml(link)}">${escapeHtml(say('mail_action'))}</a></p><p>${escapeHtml(say('mail_expires'))}</p><p>${escapeHtml(say('mail_ignore'))}</p>`,
  })
}

/**
 * The reset mail, for an address that has an account. Overrides the
 * framework's job to send it in the reader's language.
 *
 * Every attempt needs a token of its own, because only its hash is kept, and a
 * new one is refused for a minute after the last (`passwordReset.throttle`).
 * So a retry waits longer than that minute. Sooner, it would find itself
 * throttled, count as done, and the mail would never be sent.
 */
export default new Job({
  name: 'SendPasswordResetEmail',
  description: 'Sends a password reset email in the language it was asked for in',
  queue: 'emails',
  tries: 3,
  backoff: [90, 180, 300],

  async handle(payload: PasswordResetPayload) {
    if (!payload?.email)
      throw new Error('Email is required to send password reset')
    // The demo's own accounts, and every other address nobody can read.
    if (!isDeliverableEmail(payload.email))
      return

    await passwordResets(payload.email).sendEmail({
      deliver: delivery => deliver(delivery, payload.locale ?? 'en'),
    })
  },
})
