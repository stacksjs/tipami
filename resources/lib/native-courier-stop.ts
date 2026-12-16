/**
 * Non-sensitive client-side trace for courier stop updates (#206).
 *
 * Distinguishes skipped taps, pre-relay session/storage failures, request
 * timeouts, and transport failures before the relay observes a stop mutation,
 * using only numeric stop IDs, millisecond durations, booleans, and fixed
 * enums. Never records PIN digits, bearer tokens, addresses, or error text.
 */

export const COURIER_STOP_TRACE_HEADER = 'x-tipami-courier-stop'

export type CourierStopAction = 'start' | 'complete' | 'fail'
export type CourierStopStage = 'skipped' | 'session' | 'transport' | 'timeout' | 'http' | 'ok'
export type CourierStopReason
  = | 'none'
    | 'no_stop'
    | 'reporting'
    | 'pin_not_ready'
    | 'working'
    | 'loading'
    | 'no_session'
    | 'session_changed'
    | 'storage_error'
    | 'timeout'
    | 'transport_error'
    | 'session_replaced'
    | 'pin_invalid'
    | 'pin_locked'
    | 'http_error'

export interface CourierStopTrace {
  stopId: number
  action: CourierStopAction
  stage: CourierStopStage
  reason: CourierStopReason
  pinRequired: boolean
  status: number
  elapsedMs: number
}

const ACTIONS = new Set<CourierStopAction>(['start', 'complete', 'fail'])
const STAGES = new Set<CourierStopStage>(['skipped', 'session', 'transport', 'timeout', 'http', 'ok'])
const REASONS = new Set<CourierStopReason>([
  'none',
  'no_stop',
  'reporting',
  'pin_not_ready',
  'working',
  'loading',
  'no_session',
  'session_changed',
  'storage_error',
  'timeout',
  'transport_error',
  'session_replaced',
  'pin_invalid',
  'pin_locked',
  'http_error',
])

export function classifyNativeSendError(cause: unknown): { stage: 'session' | 'timeout' | 'transport', reason: 'session_changed' | 'storage_error' | 'timeout' | 'transport_error' } {
  const code = typeof cause === 'object' && cause !== null && 'code' in cause ? String((cause as { code?: unknown }).code ?? '') : ''
  if (code === 'SESSION_CHANGED')
    return { stage: 'session', reason: 'session_changed' }
  if (code === 'SECURE_SESSION_UNAVAILABLE')
    return { stage: 'session', reason: 'storage_error' }

  const name = cause instanceof Error
    ? cause.name
    : typeof cause === 'object' && cause !== null && 'name' in cause
      ? String((cause as { name?: unknown }).name ?? '')
      : ''
  if (name === 'TimeoutError' || name === 'AbortError')
    return { stage: 'timeout', reason: 'timeout' }

  return { stage: 'transport', reason: 'transport_error' }
}

export function encodeCourierStopTrace(trace: CourierStopTrace): string {
  const stopId = Number.isFinite(trace.stopId) ? Math.max(0, Math.round(trace.stopId)) : 0
  const status = Number.isFinite(trace.status) ? Math.max(0, Math.min(599, Math.round(trace.status))) : 0
  const elapsedMs = Number.isFinite(trace.elapsedMs) ? Math.max(0, Math.round(trace.elapsedMs)) : 0
  return [
    `id=${stopId}`,
    `a=${trace.action}`,
    `st=${trace.stage}`,
    `r=${trace.reason}`,
    `p=${trace.pinRequired ? '1' : '0'}`,
    `c=${status}`,
    `ms=${elapsedMs}`,
  ].join(';')
}

function parseNonNegativeInt(raw: string | undefined, max: number): number | null {
  if (!raw || !/^\d{1,12}$/.test(raw))
    return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null
}

/**
 * Strictly parse only the allowlisted numeric values, booleans, and fixed
 * enums from the courier stop trace header. Rejects any unexpected content.
 */
export function parseCourierStopTrace(header: string | null | undefined): CourierStopTrace | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > 200)
    return null
  const fields = new Map<string, string>()
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0 || eq === part.length - 1)
      return null
    const key = part.slice(0, eq)
    const value = part.slice(eq + 1)
    if (fields.has(key))
      return null
    fields.set(key, value)
  }
  const stopId = parseNonNegativeInt(fields.get('id'), 1_000_000_000)
  const action = fields.get('a') as CourierStopAction | undefined
  const stage = fields.get('st') as CourierStopStage | undefined
  const reason = fields.get('r') as CourierStopReason | undefined
  const pinRequired = fields.get('p')
  const status = parseNonNegativeInt(fields.get('c'), 599)
  const elapsedMs = parseNonNegativeInt(fields.get('ms'), 3_600_000)

  if (fields.size !== 7
    || stopId === null
    || !action || !ACTIONS.has(action)
    || !stage || !STAGES.has(stage)
    || !reason || !REASONS.has(reason)
    || (pinRequired !== '0' && pinRequired !== '1')
    || status === null
    || (status !== 0 && status < 100)
    || elapsedMs === null) {
    return null
  }
  return {
    stopId,
    action,
    stage,
    reason,
    pinRequired: pinRequired === '1',
    status,
    elapsedMs,
  }
}
