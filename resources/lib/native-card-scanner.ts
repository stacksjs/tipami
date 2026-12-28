/**
 * Craft native card-scanner bridge contract (matches `craft-native/window` from
 * `craft-native/craft#662`; kept local until `craft-native` fixes Xcode 16.4
 * compilation of `ActivityState.pending` in `CraftLiveActivities.swift`).
 */
export type CraftCardScannerField = 'number' | 'expiry' | 'cvc'

export interface CraftCardScannerSupport {
  supported: boolean
  fields: CraftCardScannerField[]
  supportsBackSideCvc: boolean
  reason?: string
}

export interface CraftCardScanOptions {
  captureCvc?: boolean
  allowManualFallback?: boolean
  title?: string
  backSidePrompt?: string
  signal?: AbortSignal
}

export interface CraftCardScanResult {
  cancelled: boolean
  number?: string
  expiryMonth?: number
  expiryYear?: number
  cvc?: string
  capturedFields: CraftCardScannerField[]
  partial: boolean
  manualFallback?: boolean
}

export interface CraftCardScanner {
  isSupported: () => Promise<CraftCardScannerSupport>
  scan: (options?: CraftCardScanOptions) => Promise<CraftCardScanResult>
}

/**
 * PCI-safe native payment-card camera scanner adapter and review state helper
 * for Tipami mobile add-card flows (#227).
 *
 * Raw card numbers, expiry dates, and CVCs stay strictly in ephemeral client
 * memory for manual review before provider-owned tokenization. Nothing in this
 * module persists card data to storage, logs raw digits, or auto-submits a scan.
 */

export interface NativeCardDraft {
  /** Non-sensitive cardholder name kept across scan retries and interruptions. */
  cardholderName: string
  /** Non-sensitive billing postal code kept across scan retries and interruptions. */
  postalCode: string
  /** Digits-only card number (12-19 digits when complete). */
  number: string
  /** Two-digit expiry month (`01`..`12`) or empty when unread. */
  expiryMonth: string
  /** Four-digit expiry year (`2026`, ...) or empty when unread. */
  expiryYear: string
  /** Security code (3-4 digits) or empty; always editable and required before tokenization. */
  cvc: string
}

export type CardScanStatus =
  | 'idle'
  | 'captured'
  | 'partial'
  | 'cancelled'
  | 'manual_fallback'
  | 'permission_denied'
  | 'unsupported'
  | 'interrupted'
  | 'error'

export interface CardScanOutcome {
  status: CardScanStatus
  draft: NativeCardDraft
  capturedFields: CraftCardScannerField[]
  missingFields: CraftCardScannerField[]
  /** True whenever the user must review/confirm before invoking tokenization (always true on scan). */
  requiresReview: boolean
}

export interface CardScanDiagnostic {
  status: CardScanStatus
  capturedFields: CraftCardScannerField[]
  missingFields: CraftCardScannerField[]
  partial: boolean
}

export interface NativeCardValidationResult {
  valid: boolean
  missing: CraftCardScannerField[]
  invalid: CraftCardScannerField[]
}

export interface NativeCardScannerHost {
  cardScanner?: CraftCardScanner
}

export function emptyCardDraft(preserve?: Partial<Pick<NativeCardDraft, 'cardholderName' | 'postalCode'>>): NativeCardDraft {
  return {
    cardholderName: String(preserve?.cardholderName ?? ''),
    postalCode: String(preserve?.postalCode ?? ''),
    number: '',
    expiryMonth: '',
    expiryYear: '',
    cvc: '',
  }
}

/** Clear sensitive PAN/expiry/CVC fields while preserving safe non-sensitive form fields. */
export function clearSensitiveCardFields(draft: NativeCardDraft): NativeCardDraft {
  return {
    cardholderName: draft.cardholderName,
    postalCode: draft.postalCode,
    number: '',
    expiryMonth: '',
    expiryYear: '',
    cvc: '',
  }
}

function digitsOnly(value: unknown, maxLength: number): string {
  return String(value ?? '').replace(/\D+/g, '').slice(0, maxLength)
}

function normalizeExpiryMonth(value: unknown): string {
  const num = Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 12)
    return ''
  return String(num).padStart(2, '0')
}

function normalizeExpiryYear(value: unknown): string {
  const num = Number(value)
  if (!Number.isInteger(num))
    return ''
  if (num >= 0 && num <= 99)
    return String(2000 + num)
  if (num >= 2000 && num <= 2099)
    return String(num)
  return ''
}

export function luhnValid(digits: string): boolean {
  if (!/^\d{12,19}$/.test(digits))
    return false
  let sum = 0
  let doubleNext = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i])
    if (doubleNext) {
      digit *= 2
      if (digit > 9)
        digit -= 9
    }
    sum += digit
    doubleNext = !doubleNext
  }
  return sum % 10 === 0
}

/** Validate a reviewed card draft before invoking provider-owned tokenization. */
export function validateCardDraft(draft: NativeCardDraft, now = new Date()): NativeCardValidationResult {
  const missing: CraftCardScannerField[] = []
  const invalid: CraftCardScannerField[] = []

  const number = digitsOnly(draft.number, 19)
  if (!number)
    missing.push('number')
  else if (!luhnValid(number))
    invalid.push('number')

  const monthNum = Number(draft.expiryMonth)
  const yearNum = Number(draft.expiryYear)
  if (!draft.expiryMonth.trim() || !draft.expiryYear.trim()) {
    missing.push('expiry')
  }
  else if (!Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12 || !Number.isInteger(yearNum) || yearNum < 2000 || yearNum > 2099) {
    invalid.push('expiry')
  }
  else {
    const currentYear = now.getFullYear()
    const currentMonth = now.getMonth() + 1
    if (yearNum < currentYear || (yearNum === currentYear && monthNum < currentMonth))
      invalid.push('expiry')
  }

  const cvc = digitsOnly(draft.cvc, 4)
  if (!cvc)
    missing.push('cvc')
  else if (cvc.length < 3 || cvc.length > 4)
    invalid.push('cvc')

  return {
    valid: missing.length === 0 && invalid.length === 0,
    missing,
    invalid,
  }
}

/** Probe whether the current native host exposes `craft.cardScanner`. */
export async function probeNativeCardScanner(host: NativeCardScannerHost | null | undefined): Promise<CraftCardScannerSupport> {
  if (typeof host?.cardScanner?.isSupported !== 'function' || typeof host.cardScanner.scan !== 'function') {
    return {
      supported: false,
      fields: [],
      supportsBackSideCvc: false,
      reason: 'bridge_unavailable',
    }
  }
  try {
    const support = await host.cardScanner.isSupported()
    return {
      supported: Boolean(support?.supported),
      fields: Array.isArray(support?.fields) ? support.fields : [],
      supportsBackSideCvc: Boolean(support?.supportsBackSideCvc),
      ...(support?.reason ? { reason: String(support.reason) } : {}),
    }
  }
  catch {
    return {
      supported: false,
      fields: [],
      supportsBackSideCvc: false,
      reason: 'probe_failed',
    }
  }
}

/**
 * Merge a normalized Craft camera scan into the current form draft.
 *
 * - Never invents missing expiry or CVC values.
 * - Preserves safe non-sensitive fields (`cardholderName`, `postalCode`).
 * - Leaves every field editable for mandatory user review before tokenization.
 */
export function applyCardScanToDraft(current: NativeCardDraft, scan: CraftCardScanResult): CardScanOutcome {
  if (scan.manualFallback) {
    return {
      status: 'manual_fallback',
      draft: { ...current },
      capturedFields: [],
      missingFields: ['number', 'expiry', 'cvc'],
      requiresReview: true,
    }
  }

  if (scan.cancelled) {
    return {
      status: 'cancelled',
      draft: { ...current },
      capturedFields: [],
      missingFields: validateCardDraft(current).missing,
      requiresReview: true,
    }
  }

  const scannedNumber = scan.number ? digitsOnly(scan.number, 19) : ''
  const scannedMonth = normalizeExpiryMonth(scan.expiryMonth)
  const scannedYear = normalizeExpiryYear(scan.expiryYear)
  const scannedCvc = scan.cvc ? digitsOnly(scan.cvc, 4) : ''

  const next: NativeCardDraft = {
    cardholderName: current.cardholderName,
    postalCode: current.postalCode,
    number: scannedNumber || current.number,
    expiryMonth: scannedMonth && scannedYear ? scannedMonth : current.expiryMonth,
    expiryYear: scannedMonth && scannedYear ? scannedYear : current.expiryYear,
    cvc: scannedCvc.length >= 3 && scannedCvc.length <= 4 ? scannedCvc : current.cvc,
  }

  const capturedFields: CraftCardScannerField[] = []
  if (scannedNumber)
    capturedFields.push('number')
  if (scannedMonth && scannedYear)
    capturedFields.push('expiry')
  if (scannedCvc.length >= 3 && scannedCvc.length <= 4)
    capturedFields.push('cvc')

  const missingFields: CraftCardScannerField[] = []
  if (!next.number)
    missingFields.push('number')
  if (!next.expiryMonth || !next.expiryYear)
    missingFields.push('expiry')
  if (!next.cvc)
    missingFields.push('cvc')

  const partial = Boolean(scan.partial) || missingFields.length > 0
  return {
    status: partial ? 'partial' : 'captured',
    draft: next,
    capturedFields,
    missingFields,
    requiresReview: true,
  }
}

function classifyScanError(cause: unknown, signal?: AbortSignal): CardScanStatus {
  if (signal?.aborted)
    return 'interrupted'
  const code = cause && typeof cause === 'object' && 'code' in cause ? String((cause as { code?: unknown }).code ?? '').toLowerCase() : ''
  const message = cause instanceof Error ? cause.message.toLowerCase() : String(cause ?? '').toLowerCase()
  if (code.includes('permission') || code.includes('denied') || message.includes('permission'))
    return 'permission_denied'
  if (code.includes('unsupported') || code.includes('unavailable') || message.includes('unsupported'))
    return 'unsupported'
  if (code.includes('abort') || code.includes('cancel') || code.includes('interrupt') || message.includes('background'))
    return 'interrupted'
  return 'error'
}

/**
 * Run a single on-device card scan session and return an editable review
 * outcome. Never auto-submits or persists sensitive card data.
 */
export async function scanCardIntoDraft(
  host: NativeCardScannerHost | null | undefined,
  current: NativeCardDraft,
  options: CraftCardScanOptions = {},
): Promise<CardScanOutcome> {
  const support = await probeNativeCardScanner(host)
  if (!support.supported || !host?.cardScanner) {
    return {
      status: 'unsupported',
      draft: { ...current },
      capturedFields: [],
      missingFields: validateCardDraft(current).missing,
      requiresReview: true,
    }
  }

  try {
    const result = await host.cardScanner.scan({
      captureCvc: options.captureCvc ?? support.supportsBackSideCvc,
      allowManualFallback: options.allowManualFallback ?? true,
      ...(options.title ? { title: options.title } : {}),
      ...(options.backSidePrompt ? { backSidePrompt: options.backSidePrompt } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return applyCardScanToDraft(current, result)
  }
  catch (cause) {
    return {
      status: classifyScanError(cause, options.signal),
      draft: { ...current },
      capturedFields: [],
      missingFields: validateCardDraft(current).missing,
      requiresReview: true,
    }
  }
}

/** Redacted, digit-free diagnostic summary safe for telemetry or error breadcrumbs. */
export function sanitizeCardScanDiagnostic(outcome: CardScanOutcome): CardScanDiagnostic {
  return {
    status: outcome.status,
    capturedFields: [...outcome.capturedFields],
    missingFields: [...outcome.missingFields],
    partial: outcome.status === 'partial',
  }
}
