import { Action } from '@stacksjs/actions'
import { mail } from '@stacksjs/email'
import { log } from '@stacksjs/logging'
import { schema } from '@stacksjs/validation'
import { storefrontOrigin } from './Request/context'

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isDeliverableEmail(address: string): boolean {
  const clean = address.trim().toLowerCase()
  return Boolean(clean && clean.includes('@') && !clean.endsWith('.invalid') && !clean.endsWith('.test') && !clean.endsWith('.example'))
}

/**
 * Dispatched to, not requested.
 *
 * `app/Events.ts` maps `'user:registered'` onto this action, and the event
 * system calls `handle(payload, event)` with the payload alone.
 */
export default new Action({
  name: 'SendWelcomeEmail',
  description: 'Sends a welcome email to newly registered Tipami users',
  invocation: 'event',

  validations: {
    to: { rule: schema.string().email().required() },
    name: { rule: schema.string().min(1).max(100) },
  },

  async handle(user) {
    if (!isDeliverableEmail(user.to)) {
      return { success: true, skipped: true, message: `Skipped non-deliverable address ${user.to}` }
    }

    const name = user.name || 'there'
    const origin = storefrontOrigin()
    const discoverUrl = `${origin}/discover`

    log.debug(`[action] Sending welcome email to ${user.to}`)

    await mail.send({
      to: user.to,
      subject: 'Welcome to Tipami',
      text: `Hi ${name},\n\nWelcome to Tipami. Discover independent neighborhood restaurants, bakeries, cafes, and farms with 0% commission: ${discoverUrl}`,
      html: `<p>Hi ${escapeHtml(name)},</p><p>Welcome to Tipami. Discover independent neighborhood restaurants, bakeries, cafes, and farms with 0% commission.</p><p><a href="${escapeHtml(discoverUrl)}">Explore places near you</a></p>`,
    })

    log.info(`[action] Welcome email sent to ${user.to}`)

    return {
      success: true,
      message: `Welcome email sent to ${user.to}`,
    }
  },
})
