import type { HostedPaymentSurfaceState, SafariErrorIndicators } from './ios-payment-accessibility'

export type HostedPaymentProbeTarget = 'edge-payment-shell' | 'edge-payment-notice'

const probePaths: Record<HostedPaymentProbeTarget, string> = {
  // Unauthenticated, grant-free paths only. Never include query strings, tokens, or payment grants.
  'edge-payment-shell': '/payment/native',
  'edge-payment-notice': '/api/payment/notice',
}

export interface HostedPaymentAvailabilityProbe {
  at: string
  target: HostedPaymentProbeTarget
  status: number | null
  ok: boolean
  ttfbMs: number
  totalMs: number
  contentBytes: number | null
  cfRay: string | null
  cfCacheStatus: string | null
  serverTiming: string | null
  errorKind: 'timeout' | 'abort' | 'network' | null
}

export interface HostedPaymentHandoffRecord {
  attempt: number
  stage: string
  continueTappedAt: string
  stripeTestModeAt: string | null
  stripeTestModeElapsedMs: number | null
  cardNumberAt: string | null
  cardNumberElapsedMs: number | null
  failedStep: 'stripe-test-mode' | 'card-number' | 'other' | null
  failedAt: string | null
  failedElapsedMs: number | null
  surfaceState: HostedPaymentSurfaceState | null
  safariErrorIndicators: SafariErrorIndicators | null
  probes: {
    onContinue: HostedPaymentAvailabilityProbe[]
    onFailure: HostedPaymentAvailabilityProbe[]
  }
}

const cfRayPattern = /^[a-f0-9]{8,32}-[A-Z]{3}$/
const cfCacheStatusPattern = /^[A-Z_-]{1,24}$/
const serverTimingPattern = /^[\x20-\x7E]{1,120}$/

function sanitizeHeader(value: string | null, pattern: RegExp): string | null {
  if (!value)
    return null
  const trimmed = value.trim()
  return pattern.test(trimmed) ? trimmed : null
}

function classifyFetchError(error: unknown): 'timeout' | 'abort' | 'network' {
  if (error && typeof error === 'object' && 'name' in error) {
    const name = String((error as { name?: unknown }).name)
    if (name === 'TimeoutError')
      return 'timeout'
    if (name === 'AbortError')
      return 'abort'
  }
  return 'network'
}

/**
 * Probe edge/origin availability for a fixed, grant-free payment path without
 * sending credentials or retaining any URL, query string, or response body.
 */
export async function probeHostedPaymentEndpoint(
  origin: string,
  target: HostedPaymentProbeTarget,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<HostedPaymentAvailabilityProbe> {
  const startedAt = new Date().toISOString()
  const startedMs = performance.now()
  const url = new URL(probePaths[target], origin)
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const ttfbMs = Math.round(performance.now() - startedMs)
    let contentBytes: number | null = null
    try {
      const buffer = await response.arrayBuffer()
      contentBytes = buffer.byteLength
    }
    catch {}
    const totalMs = Math.round(performance.now() - startedMs)
    return {
      at: startedAt,
      target,
      status: response.status,
      ok: response.ok,
      ttfbMs,
      totalMs,
      contentBytes,
      cfRay: sanitizeHeader(response.headers.get('cf-ray'), cfRayPattern),
      cfCacheStatus: sanitizeHeader(response.headers.get('cf-cache-status'), cfCacheStatusPattern),
      serverTiming: sanitizeHeader(response.headers.get('server-timing'), serverTimingPattern),
      errorKind: null,
    }
  }
  catch (error) {
    const totalMs = Math.round(performance.now() - startedMs)
    return {
      at: startedAt,
      target,
      status: null,
      ok: false,
      ttfbMs: totalMs,
      totalMs,
      contentBytes: null,
      cfRay: null,
      cfCacheStatus: null,
      serverTiming: null,
      errorKind: classifyFetchError(error),
    }
  }
}

export async function probeHostedPaymentAvailability(
  origin: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<HostedPaymentAvailabilityProbe[]> {
  return Promise.all([
    probeHostedPaymentEndpoint(origin, 'edge-payment-shell', fetchImpl, timeoutMs),
    probeHostedPaymentEndpoint(origin, 'edge-payment-notice', fetchImpl, timeoutMs),
  ])
}

/**
 * Correlate each iOS Safari payment handoff's timing with grant-free edge and
 * origin probes captured when Continue is tapped and on handoff failure.
 */
export function createHostedPaymentHandoffTracker(options: {
  origin: string
  stages?: readonly string[]
  probe?: (origin: string) => Promise<HostedPaymentAvailabilityProbe[]>
  now?: () => number
  isoNow?: () => string
}) {
  const probeFn = options.probe ?? (targetOrigin => probeHostedPaymentAvailability(targetOrigin))
  const now = options.now ?? (() => performance.now())
  const isoNow = options.isoNow ?? (() => new Date().toISOString())
  const stages = options.stages ?? []
  const records: Array<{ record: HostedPaymentHandoffRecord, startedMs: number }> = []
  const pendingProbes = new Set<Promise<void>>()

  function launchProbe(bucket: HostedPaymentAvailabilityProbe[]) {
    const task = probeFn(options.origin)
      .then((results) => {
        bucket.push(...results)
      })
      .catch(() => {})
      .finally(() => {
        pendingProbes.delete(task)
      })
    pendingProbes.add(task)
    return task
  }

  function currentEntry() {
    return records[records.length - 1]
  }

  function observeNote(line: string) {
    if (line === 'systemtap Continue: ok') {
      const attempt = records.length + 1
      const stage = stages[attempt - 1] ?? `handoff-${attempt}`
      const record: HostedPaymentHandoffRecord = {
        attempt,
        stage,
        continueTappedAt: isoNow(),
        stripeTestModeAt: null,
        stripeTestModeElapsedMs: null,
        cardNumberAt: null,
        cardNumberElapsedMs: null,
        failedStep: null,
        failedAt: null,
        failedElapsedMs: null,
        surfaceState: null,
        safariErrorIndicators: null,
        probes: { onContinue: [], onFailure: [] },
      }
      records.push({ record, startedMs: now() })
      void launchProbe(record.probes.onContinue)
      return
    }

    const active = currentEntry()
    if (!active)
      return

    if (line === 'expect Stripe test mode: ok' && active.record.stripeTestModeAt === null) {
      active.record.stripeTestModeAt = isoNow()
      active.record.stripeTestModeElapsedMs = Math.round(now() - active.startedMs)
    }
    else if (line === 'expect Card number: ok' && active.record.cardNumberAt === null) {
      active.record.cardNumberAt = isoNow()
      active.record.cardNumberElapsedMs = Math.round(now() - active.startedMs)
    }
    else if (line.startsWith('FAIL ') || line.endsWith(': fail')) {
      const step = line.includes('Stripe test mode')
        ? 'stripe-test-mode'
        : line.includes('Card number')
          ? 'card-number'
          : 'other'
      recordFailure(step)
    }
  }

  function recordFailure(
    step: 'stripe-test-mode' | 'card-number' | 'other',
    surface?: { surfaceState: HostedPaymentSurfaceState, safariErrorIndicators: SafariErrorIndicators },
  ) {
    const active = currentEntry()
    if (!active)
      return
    if (surface) {
      active.record.surfaceState = surface.surfaceState
      active.record.safariErrorIndicators = surface.safariErrorIndicators
    }
    if (active.record.failedAt !== null)
      return
    active.record.failedStep = step
    active.record.failedAt = isoNow()
    active.record.failedElapsedMs = Math.round(now() - active.startedMs)
    void launchProbe(active.record.probes.onFailure)
  }

  function attachFailureSurface(surface: { surfaceState: HostedPaymentSurfaceState, safariErrorIndicators: SafariErrorIndicators }) {
    const active = currentEntry()
    if (!active)
      return
    active.record.surfaceState = surface.surfaceState
    active.record.safariErrorIndicators = surface.safariErrorIndicators
    // If Safari failed before reaching Card number and no failure probe ran yet, capture one now.
    if (active.record.cardNumberAt === null && active.record.failedAt === null) {
      const step = active.record.stripeTestModeAt === null ? 'stripe-test-mode' : 'card-number'
      recordFailure(step, surface)
    }
  }

  async function drain(timeoutMs = 16_000) {
    if (pendingProbes.size === 0)
      return
    await Promise.race([
      Promise.allSettled([...pendingProbes]),
      Bun.sleep(timeoutMs),
    ])
  }

  function summary(): HostedPaymentHandoffRecord[] {
    return records.map(entry => entry.record)
  }

  return { observeNote, recordFailure, attachFailureSurface, drain, summary }
}
