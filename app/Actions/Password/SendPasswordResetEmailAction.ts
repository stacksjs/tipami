import { Action } from '@stacksjs/actions/runtime'
import { normalizeAuthEmail, RateLimiter } from '@stacksjs/auth'
import { log } from '@stacksjs/logging'
import { job } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'
import { SITE_LOCALES } from '../../Shared/locale-path'
import { currentLocale } from '../Locale/translate'

/**
 * "Forgot your password?", in the language it was asked in.
 *
 * The framework's action knows no language, so its mail is always English.
 * This one hands the language to the job, and hands the job every address
 * without looking it up: known or not, the same work happens here and the same
 * answer goes back, so neither the words nor the time say who has an account.
 * The job finds out, and sends nothing to somebody who has none.
 */
const NEUTRAL_RESPONSE = 'If an account exists for that email address, a password reset link has been sent.'

export default new Action({
  name: 'SendPasswordResetEmailAction',
  description: 'Send a password reset email in the reader\'s language',
  method: 'POST',

  validations: {
    email: { rule: schema.string().email().required() },
  },

  async handle(request) {
    const email = normalizeAuthEmail(String(request.get('email') ?? ''))
    if (!email)
      return response.error('Email is required', 422)

    // Per mailbox, on top of the route's limit per caller.
    const limitKey = `password_reset:${email}`
    if (await RateLimiter.isRateLimited(limitKey))
      return response.error('Too many password reset attempts. Please try again later.', 429)
    await RateLimiter.recordFailedAttempt(limitKey)

    const asked = String(request.get('locale') ?? '')
    const locale = SITE_LOCALES.includes(asked) ? asked : currentLocale()

    try {
      await job('SendPasswordResetEmailJob', { email, locale }).onQueue('emails').dispatch()
    }
    catch (error) {
      // Logged, not answered: a 500 here would be a different answer.
      log.error('[password-reset] could not queue the reset mail', error)
    }

    return response.success(NEUTRAL_RESPONSE)
  },
})
