import { describe, expect, spyOn, test } from 'bun:test'
import { log } from '@stacksjs/logging'
import { classifyProviderError, PaymentInconsistencyError, reportProviderFailure } from '../../app/Actions/Payment/provider-error'

function stripeError(type: string, statusCode?: number, code?: string, message = 'Stripe said no') {
  return Object.assign(new Error(message), { type, ...(statusCode ? { statusCode } : {}), ...(code ? { code } : {}) })
}

describe('classifying a failed provider call', () => {
  test('requests Stripe refuses are permanent: they fail the same way every time', () => {
    for (const error of [
      stripeError('StripeAuthenticationError', 401, 'api_key_expired'),
      stripeError('StripePermissionError', 403),
      stripeError('StripeInvalidRequestError', 400, 'parameter_invalid_integer'),
      stripeError('StripeInvalidRequestError', 404, 'resource_missing'),
      stripeError('StripeIdempotencyError', 400, 'idempotency_key_in_use'),
      stripeError('StripeCardError', 402, 'card_declined'),
      new PaymentInconsistencyError('The stored Stripe transfer attempt is inconsistent.'),
    ])
      expect(classifyProviderError(error).permanent).toBe(true)
  })

  test('outages, rate limits, lock timeouts and network failures are transient', () => {
    for (const error of [
      stripeError('StripeConnectionError'),
      stripeError('StripeAPIError', 500),
      stripeError('StripeRateLimitError', 429, 'rate_limit'),
      stripeError('StripeInvalidRequestError', 429, 'lock_timeout'),
      stripeError('StripeInvalidRequestError', 409, 'lock_timeout'),
      stripeError('StripeInvalidRequestError', 400, 'balance_insufficient'),
      new TypeError('fetch failed'),
      new Error('The HTTP response was lost after Stripe created the transfer'),
      'something odd',
      null,
    ])
      expect(classifyProviderError(error).permanent).toBe(false)
  })

  test('keeps the code and message an operator needs, bounded and on one line', () => {
    const failure = classifyProviderError(stripeError('StripeAuthenticationError', 401, 'api_key_expired', `Expired API Key provided:\n${'x'.repeat(800)}`))
    expect(failure).toMatchObject({ permanent: true, code: 'api_key_expired', statusCode: 401 })
    expect(failure.reason.startsWith('api_key_expired: Expired API Key provided: x')).toBe(true)
    expect(failure.reason).not.toContain('\n')
    expect(failure.reason.length).toBe(500)
  })

  test('logs permanent failures as errors and transient ones as warnings, with their context', () => {
    const error = spyOn(log, 'error').mockImplementation(async () => {})
    const warn = spyOn(log, 'warn').mockImplementation(async () => {})
    try {
      const refused = stripeError('StripePermissionError', 403)
      expect(reportProviderFailure('Refund failed', refused, { orderId: 7 }).permanent).toBe(true)
      expect(error).toHaveBeenCalledWith('Refund failed', refused, expect.objectContaining({ orderId: 7, permanent: true, statusCode: 403 }))

      expect(reportProviderFailure('Refund failed', stripeError('StripeAPIError', 502), { orderId: 8 }).permanent).toBe(false)
      expect(warn).toHaveBeenCalledWith('Refund failed', expect.objectContaining({ orderId: 8, permanent: false, statusCode: 502 }))
    }
    finally {
      error.mockRestore()
      warn.mockRestore()
    }
  })
})
