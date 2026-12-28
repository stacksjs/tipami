import { describe, expect, test } from 'bun:test'
import mobileConfig from '../../config/mobile'
import type {
  CraftCardScanOptions,
  CraftCardScanResult,
  CraftCardScannerSupport,
} from '../../resources/lib/native-card-scanner'
import {
  clearSensitiveCardFields,
  emptyCardDraft,
  probeNativeCardScanner,
  sanitizeCardScanDiagnostic,
  scanCardIntoDraft,
  validateCardDraft,
} from '../../resources/lib/native-card-scanner'

// Stripe test card number (valid Luhn, never a real card).
const TEST_CARD_PAN = '4242424242424242'

function fakeHost(
  support: CraftCardScannerSupport,
  scanImpl: (options?: CraftCardScanOptions) => Promise<CraftCardScanResult>,
) {
  return {
    cardScanner: {
      isSupported: async () => support,
      scan: scanImpl,
    },
  }
}

describe('native card scanner integration (#227)', () => {
  test('config/mobile.ts keeps cardScanner disabled while craft-native is pinned at 0.0.600 (craft-native/craft#690)', () => {
    expect(mobileConfig.ios?.capabilities?.cardScanner).toBe(false)
    expect(mobileConfig.android?.capabilities?.cardScanner).toBe(false)
  })

  test('degrades cleanly to unsupported when the native bridge is absent or reports unsupported', async () => {
    const absent = await probeNativeCardScanner({})
    expect(absent.supported).toBe(false)

    const initial = emptyCardDraft({ cardholderName: 'Ada Lovelace', postalCode: '90401' })
    const outcome = await scanCardIntoDraft({}, initial)
    expect(outcome.status).toBe('unsupported')
    expect(outcome.requiresReview).toBe(true)
    expect(outcome.draft.cardholderName).toBe('Ada Lovelace')
    expect(outcome.draft.postalCode).toBe('90401')
    expect(outcome.draft.number).toBe('')
  })

  test('prefills recognized number and expiry, never invents missing CVC, and requires manual review', async () => {
    const initial = emptyCardDraft({ cardholderName: 'Ada Lovelace', postalCode: '90401' })
    const host = fakeHost(
      { supported: true, fields: ['number', 'expiry'], supportsBackSideCvc: false },
      async (opts) => {
        expect(opts?.captureCvc).toBe(false)
        expect(opts?.allowManualFallback).toBe(true)
        return {
          cancelled: false,
          number: '4242 4242 4242 4242',
          expiryMonth: 8,
          expiryYear: 2029,
          capturedFields: ['number', 'expiry'],
          partial: true,
        }
      },
    )

    const outcome = await scanCardIntoDraft(host, initial)
    expect(outcome.status).toBe('partial')
    expect(outcome.requiresReview).toBe(true)
    expect(outcome.draft.cardholderName).toBe('Ada Lovelace')
    expect(outcome.draft.postalCode).toBe('90401')
    expect(outcome.draft.number).toBe(TEST_CARD_PAN)
    expect(outcome.draft.expiryMonth).toBe('08')
    expect(outcome.draft.expiryYear).toBe('2029')
    expect(outcome.draft.cvc).toBe('')
    expect(outcome.capturedFields).toEqual(['number', 'expiry'])
    expect(outcome.missingFields).toEqual(['cvc'])

    // Missing CVC fails review validation until the buyer enters it manually.
    const beforeCvc = validateCardDraft(outcome.draft, new Date('2026-12-28T00:00:00Z'))
    expect(beforeCvc.valid).toBe(false)
    expect(beforeCvc.missing).toEqual(['cvc'])

    const reviewed = validateCardDraft({ ...outcome.draft, cvc: '424' }, new Date('2026-12-28T00:00:00Z'))
    expect(reviewed.valid).toBe(true)
  })

  test('accepts deliberate back-side CVC capture when supported and redacts all digits from diagnostics', async () => {
    const host = fakeHost(
      { supported: true, fields: ['number', 'expiry', 'cvc'], supportsBackSideCvc: true },
      async (opts) => {
        expect(opts?.captureCvc).toBe(true)
        return {
          cancelled: false,
          number: TEST_CARD_PAN,
          expiryMonth: 12,
          expiryYear: 30,
          cvc: '842',
          capturedFields: ['number', 'expiry', 'cvc'],
          partial: false,
        }
      },
    )

    const outcome = await scanCardIntoDraft(host, emptyCardDraft())
    expect(outcome.status).toBe('captured')
    expect(outcome.draft.expiryYear).toBe('2030')
    expect(outcome.draft.cvc).toBe('842')
    expect(outcome.missingFields).toEqual([])
    expect(validateCardDraft(outcome.draft, new Date('2026-12-28T00:00:00Z')).valid).toBe(true)

    const diagnostic = JSON.stringify(sanitizeCardScanDiagnostic(outcome))
    expect(diagnostic).not.toContain('4242')
    expect(diagnostic).not.toContain('842')
    expect(diagnostic).not.toContain('2030')

    const cleared = clearSensitiveCardFields({ ...outcome.draft, cardholderName: 'Sam' })
    expect(cleared).toEqual({
      cardholderName: 'Sam',
      postalCode: '',
      number: '',
      expiryMonth: '',
      expiryYear: '',
      cvc: '',
    })
  })

  test('handles cancellation, manual fallback, permission denial, and background interruption without losing safe state', async () => {
    const initial = emptyCardDraft({ cardholderName: 'Sam', postalCode: '42103' })

    const cancelled = await scanCardIntoDraft(
      fakeHost({ supported: true, fields: ['number', 'expiry'], supportsBackSideCvc: false }, async () => ({
        cancelled: true,
        capturedFields: [],
        partial: false,
      })),
      initial,
    )
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.draft.cardholderName).toBe('Sam')
    expect(cancelled.draft.postalCode).toBe('42103')

    const manual = await scanCardIntoDraft(
      fakeHost({ supported: true, fields: ['number', 'expiry'], supportsBackSideCvc: false }, async () => ({
        cancelled: true,
        manualFallback: true,
        capturedFields: [],
        partial: false,
      })),
      initial,
    )
    expect(manual.status).toBe('manual_fallback')
    expect(manual.draft.cardholderName).toBe('Sam')

    const denied = await scanCardIntoDraft(
      fakeHost({ supported: true, fields: ['number', 'expiry'], supportsBackSideCvc: false }, async () => {
        throw Object.assign(new Error('Camera permission denied'), { code: 'CAMERA_PERMISSION_DENIED' })
      }),
      initial,
    )
    expect(denied.status).toBe('permission_denied')
    expect(denied.draft.postalCode).toBe('42103')

    const controller = new AbortController()
    controller.abort('app_backgrounded')
    const interrupted = await scanCardIntoDraft(
      fakeHost({ supported: true, fields: ['number', 'expiry'], supportsBackSideCvc: false }, async () => {
        throw new Error('Cancelled')
      }),
      initial,
      { signal: controller.signal },
    )
    expect(interrupted.status).toBe('interrupted')
    expect(interrupted.draft.cardholderName).toBe('Sam')
  })

  test('rejects invalid Luhn numbers and expired cards during manual review', () => {
    const badLuhn = validateCardDraft({
      cardholderName: 'Sam',
      postalCode: '90401',
      number: '4242424242424241',
      expiryMonth: '12',
      expiryYear: '2029',
      cvc: '123',
    }, new Date('2026-12-28T00:00:00Z'))
    expect(badLuhn.valid).toBe(false)
    expect(badLuhn.invalid).toContain('number')

    const expired = validateCardDraft({
      cardholderName: 'Sam',
      postalCode: '90401',
      number: TEST_CARD_PAN,
      expiryMonth: '11',
      expiryYear: '2026',
      cvc: '123',
    }, new Date('2026-12-28T00:00:00Z'))
    expect(expired.valid).toBe(false)
    expect(expired.invalid).toContain('expiry')
  })
})
