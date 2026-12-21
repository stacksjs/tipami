/**
 * Non-sensitive timing trace for foreground group-order refreshes (#289).
 *
 * Measures the path from iOS foreground notification (`onStateChange('active')`)
 * through screen focus, visible group refresh, and HTTP dispatch using only
 * millisecond timestamps, booleans, and fixed enums (never group codes,
 * visitor/session tokens, or URLs).
 */

export const GROUP_RESUME_TRACE_HEADER = 'x-tipami-group-resume'

export type GroupResumeTrigger = 'lifecycle' | 'appear' | 'poll' | 'load'
export type GroupResumeLifecycleState = 'active' | 'inactive' | 'background' | 'unknown'
export type GroupResumeSkipReason
  = | 'none'
    | 'not-active'
    | 'not-focused'
    | 'state-not-active'
    | 'group-not-live'
    | 'not-ready'
    | 'opening'
    | 'saving'
    | 'busy'
    | 'in-flight'

export interface GroupResumeTrace {
  trigger: GroupResumeTrigger
  activeFocused: boolean
  activeState: GroupResumeLifecycleState
  activeGroupLive: boolean
  skipReason: GroupResumeSkipReason
  foregroundAt: number
  refreshAt: number
  dispatchAt: number
}

const TRIGGERS = new Set<GroupResumeTrigger>(['lifecycle', 'appear', 'poll', 'load'])
const STATES = new Set<GroupResumeLifecycleState>(['active', 'inactive', 'background', 'unknown'])
const SKIP_REASONS = new Set<GroupResumeSkipReason>([
  'none',
  'not-active',
  'not-focused',
  'state-not-active',
  'group-not-live',
  'not-ready',
  'opening',
  'saving',
  'busy',
  'in-flight',
])

export function normalizeLifecycleState(value: unknown): GroupResumeLifecycleState {
  return value === 'active' || value === 'inactive' || value === 'background' ? value : 'unknown'
}

export function encodeGroupResumeTrace(trace: GroupResumeTrace): string {
  const foregroundAt = Math.max(0, Math.round(trace.foregroundAt))
  const refreshAt = Math.max(0, Math.round(trace.refreshAt))
  const dispatchAt = Math.max(0, Math.round(trace.dispatchAt))
  return [
    `t=${trace.trigger}`,
    `f=${trace.activeFocused ? '1' : '0'}`,
    `s=${trace.activeState}`,
    `g=${trace.activeGroupLive ? '1' : '0'}`,
    `k=${trace.skipReason}`,
    `fa=${foregroundAt}`,
    `ra=${refreshAt}`,
    `da=${dispatchAt}`,
  ].join(';')
}

function parseTimestamp(raw: string | undefined): number | null {
  if (!raw || !/^\d{1,16}$/.test(raw))
    return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * Strictly parse only the allowlisted numeric timestamps, booleans, and enums
 * from the foreground resume header. Rejects any unexpected content.
 */
export function parseGroupResumeTrace(header: string | null | undefined): GroupResumeTrace | null {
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
  const trigger = fields.get('t') as GroupResumeTrigger | undefined
  const focused = fields.get('f')
  const state = fields.get('s') as GroupResumeLifecycleState | undefined
  const groupLive = fields.get('g')
  const skipReason = fields.get('k') as GroupResumeSkipReason | undefined
  const foregroundAt = parseTimestamp(fields.get('fa'))
  const refreshAt = parseTimestamp(fields.get('ra'))
  const dispatchAt = parseTimestamp(fields.get('da'))

  if (fields.size !== 8
    || !trigger || !TRIGGERS.has(trigger)
    || (focused !== '0' && focused !== '1')
    || !state || !STATES.has(state)
    || (groupLive !== '0' && groupLive !== '1')
    || !skipReason || !SKIP_REASONS.has(skipReason)
    || foregroundAt === null || refreshAt === null || dispatchAt === null) {
    return null
  }
  return {
    trigger,
    activeFocused: focused === '1',
    activeState: state,
    activeGroupLive: groupLive === '1',
    skipReason,
    foregroundAt,
    refreshAt,
    dispatchAt,
  }
}

export interface GroupResumeStageBreakdown {
  trigger: GroupResumeTrigger | null
  activeFocused: boolean | null
  activeState: GroupResumeLifecycleState | null
  activeGroupLive: boolean | null
  skipReason: GroupResumeSkipReason | null
  foregroundNotifyMs: number | null
  focusToRefreshMs: number | null
  refreshToDispatchMs: number | null
  dispatchToRelayMs: number | null
}

export function summarizeGroupResumeStages(
  resumedAtEpoch: number,
  relayReceivedAtEpoch: number | undefined,
  trace: GroupResumeTrace | null | undefined,
): GroupResumeStageBreakdown {
  if (!trace) {
    return {
      trigger: null,
      activeFocused: null,
      activeState: null,
      activeGroupLive: null,
      skipReason: null,
      foregroundNotifyMs: null,
      focusToRefreshMs: null,
      refreshToDispatchMs: null,
      dispatchToRelayMs: null,
    }
  }
  return {
    trigger: trace.trigger,
    activeFocused: trace.activeFocused,
    activeState: trace.activeState,
    activeGroupLive: trace.activeGroupLive,
    skipReason: trace.skipReason,
    foregroundNotifyMs: resumedAtEpoch > 0 ? Math.round(trace.foregroundAt - resumedAtEpoch) : null,
    focusToRefreshMs: Math.max(0, Math.round(trace.refreshAt - trace.foregroundAt)),
    refreshToDispatchMs: Math.max(0, Math.round(trace.dispatchAt - trace.refreshAt)),
    dispatchToRelayMs: relayReceivedAtEpoch !== undefined ? Math.round(relayReceivedAtEpoch - trace.dispatchAt) : null,
  }
}

// The test relay runs on the device's loopback interface via adb reverse.
// Durations share the start of Place.load, independent of the runner clock.
export const GROUP_LOAD_HEADER = 'x-tipami-group-load'

export function groupLoadHeaders(origin: string, basketMs: number, restaurantMs: number, readyMs: number) {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1):17227$/.test(origin))
    return undefined
  return { [GROUP_LOAD_HEADER]: [basketMs, restaurantMs, readyMs].join(',') }
}

export function parseGroupLoad(header: string | null | undefined) {
  if (!header || !/^\d{1,6},\d{1,6},\d{1,6}$/.test(header))
    return null
  const [basketMs, restaurantMs, readyMs] = header.split(',').map(Number)
  if (basketMs === undefined || restaurantMs === undefined || readyMs === undefined || readyMs < basketMs || readyMs < restaurantMs)
    return null
  return { basketMs, restaurantMs, readyMs }
}
