import type { AndroidNode } from './android-horizontal-scroll'
import { visibleBounds } from './android-horizontal-scroll'

export type AndroidGroupOrderPhase = 'before-split' | 'initial-bill' | 'post-restart' | 'verify'

export type AndroidGroupOrderStage =
  | 'first-invitation'
  | 'second-invitation'
  | 'add-dish'
  | 'split-bill'
  | 'initial-guest-share'
  | 'initial-pay-my-share'
  | 'restart-reopen'
  | 'post-restart-guest-share'
  | 'post-restart-pay-my-share'
  | 'verify'

export type GroupRefreshEndpoint =
  | 'first-group'
  | 'second-group'
  | 'second-group-split-mine'
  | 'second-group-lines'

export interface GroupRefreshPayloadSummary {
  groupStatus?: string | null
  split?: boolean
  memberCount?: number
  hasMyName?: boolean
  billStatus?: string | null
  isHost?: boolean
  hasShare?: boolean
  shareStatus?: string | null
  shareAmountCents?: number | null
  itemCount?: number
}

export interface GroupRefreshObservation extends GroupRefreshPayloadSummary {
  atMs: number
  phase: AndroidGroupOrderPhase
  stage: AndroidGroupOrderStage
  endpoint: GroupRefreshEndpoint
  method: string
  status: number
  ok: boolean
  elapsedMs: number
}

export interface AndroidPlaceScreenPosition {
  viewport: [number, number, number, number] | null
  positionBand: 'top-header' | 'group-banner' | 'menu' | 'unknown'
  visibleLandmarks: Array<{ id: string, bounds: [number, number, number, number] }>
  menuActionCount: number
  menuActionBoundsRange: [number, number] | null
  groupBannerVisible: boolean
  groupBillVisible: boolean
  groupErrorVisible: boolean
  shareTotalVisible: boolean
  shareTotalBounds: [number, number, number, number] | null
  shareTotalMatchesExpected: boolean
  payMyShareVisible: boolean
  payMyShareEnabled: boolean | null
  payMyShareBounds: [number, number, number, number] | null
}

export interface SanitizedScrollGesture {
  at: number
  target: 'guest-share-total' | 'pay-my-share' | 'join-group-order' | 'menu-action' | 'group-submit' | 'other'
  viewport?: string
  from: { x: string, y: string }
  to: { x: string, y: string }
  screenIds: string[]
  startTargets: string[]
  endTargets: string[]
  screensAfter?: string[]
}

export interface InvitationTiming {
  openReturnedMs?: number
  listing?: { requestMs: number, responseMs?: number }
  menu?: { requestMs: number, responseMs?: number }
  requestMs?: number
  responseMs?: number
  sheetVisibleMs?: number
  hostVerifiedMs?: number
  load?: { basketMs: number, restaurantMs: number, readyMs: number }
}

export interface AndroidGroupOrderDiagnostics {
  phase: AndroidGroupOrderPhase
  stage: AndroidGroupOrderStage
  initialBillVerified: boolean
  postRestartVerified: boolean
  process: 'stopped' | 'same' | 'restarted' | 'unknown'
  invitations?: { first: InvitationTiming, second: InvitationTiming }
  checkpoints: {
    afterSplit?: AndroidPlaceScreenPosition
    afterInitialBill?: AndroidPlaceScreenPosition
    afterRestartOpen?: AndroidPlaceScreenPosition
    onFailure?: AndroidPlaceScreenPosition
  }
  groupRefreshes: GroupRefreshObservation[]
  scrollGestures: SanitizedScrollGesture[]
}

const TOP_HEADER_LANDMARKS = new Set([
  'native-place-story',
  'native-place-quick-split',
  'native-place-reservation-ticket',
  'native-place-tabs',
  'native-place-handoff',
])

const GROUP_LANDMARKS = new Set([
  'native-group-banner',
  'native-group-banner-text',
  'native-group-bill',
  'native-share-handoff',
  'native-share-deadline',
  'native-share-total',
  'native-share-pay',
  'native-group-error',
])

const TRACKED_LANDMARKS = new Set([
  ...TOP_HEADER_LANDMARKS,
  ...GROUP_LANDMARKS,
])

function normalizedText(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Map a group-order API pathname to a symbolic endpoint label without retaining
 * the invitation code, group URL, or query parameters.
 */
export function classifyGroupRefreshEndpoint(
  pathname: string,
  firstGroupPath: string,
  secondGroupPath: string,
): GroupRefreshEndpoint | null {
  if (pathname === firstGroupPath)
    return 'first-group'
  if (pathname === secondGroupPath)
    return 'second-group'
  if (pathname === `${secondGroupPath}/split/mine`)
    return 'second-group-split-mine'
  if (pathname === `${secondGroupPath}/lines`)
    return 'second-group-lines'
  return null
}

/**
 * Keep only structural status and guest-share numbers from a group or bill
 * response. Never retain invitation codes, diner names, share UUIDs, receipt
 * references, or tracking tokens.
 */
export function summarizeGroupRefreshPayload(
  endpoint: GroupRefreshEndpoint,
  payload: unknown,
): GroupRefreshPayloadSummary {
  const data = (payload && typeof payload === 'object' && 'data' in payload)
    ? (payload as { data?: unknown }).data
    : undefined
  if (!data || typeof data !== 'object')
    return {}

  const record = data as Record<string, unknown>

  if (endpoint === 'second-group-split-mine') {
    const share = (record.share && typeof record.share === 'object')
      ? record.share as Record<string, unknown>
      : null
    return {
      billStatus: typeof record.status === 'string' ? record.status : null,
      isHost: Boolean(record.isHost),
      hasShare: Boolean(share),
      shareStatus: typeof share?.status === 'string' ? share.status : null,
      shareAmountCents: typeof share?.amountCents === 'number' ? share.amountCents : null,
      itemCount: Array.isArray(record.items) ? record.items.length : 0,
    }
  }

  return {
    groupStatus: typeof record.status === 'string' ? record.status : null,
    split: Boolean(record.split),
    memberCount: Array.isArray(record.members) ? record.members.length : 0,
    hasMyName: typeof record.myName === 'string' && record.myName.trim().length > 0,
  }
}

/**
 * Report the visible restaurant scroll position and guest-bill landmarks from
 * UIAutomator nodes without copying raw text from arbitrary inputs or headers.
 */
export function summarizeAndroidPlaceScreenPosition(
  nodes: AndroidNode[],
  expectedGuestTotal: string,
): AndroidPlaceScreenPosition {
  const expectedTotal = normalizedText(expectedGuestTotal)
  let viewport: [number, number, number, number] | null = null
  const visibleLandmarks: Array<{ id: string, bounds: [number, number, number, number] }> = []
  let menuActionCount = 0
  let minMenuTop = Number.POSITIVE_INFINITY
  let maxMenuBottom = Number.NEGATIVE_INFINITY

  let groupBannerVisible = false
  let groupBillVisible = false
  let groupErrorVisible = false
  let shareTotalVisible = false
  let shareTotalBounds: [number, number, number, number] | null = null
  let shareTotalMatchesExpected = false
  let payMyShareVisible = false
  let payMyShareEnabled: boolean | null = null
  let payMyShareBounds: [number, number, number, number] | null = null
  let hasTopHeaderLandmark = false

  for (const node of nodes) {
    const bounds = visibleBounds(node)
    if (!bounds)
      continue

    const id = node['resource-id'] ?? ''
    const text = normalizedText(node.text)
    const desc = normalizedText(node['content-desc'])

    if (id === 'native-place-scroll' && !viewport)
      viewport = bounds

    if (TRACKED_LANDMARKS.has(id)) {
      visibleLandmarks.push({ id, bounds })
      if (TOP_HEADER_LANDMARKS.has(id))
        hasTopHeaderLandmark = true
    }

    if (id.startsWith('native-menu-item-action-')) {
      menuActionCount++
      if (bounds[1] < minMenuTop)
        minMenuTop = bounds[1]
      if (bounds[3] > maxMenuBottom)
        maxMenuBottom = bounds[3]
    }

    if (id === 'native-group-banner')
      groupBannerVisible = true
    if (id === 'native-group-bill')
      groupBillVisible = true
    if (id === 'native-group-error')
      groupErrorVisible = true

    if (id === 'native-share-total' || text === expectedTotal || desc === expectedTotal) {
      shareTotalVisible = true
      shareTotalBounds = bounds
      if (text === expectedTotal || desc === expectedTotal)
        shareTotalMatchesExpected = true
    }

    if (id === 'native-share-pay' || text === 'Pay my share' || desc === 'Pay my share') {
      payMyShareVisible = true
      payMyShareEnabled = node.enabled === 'true'
      payMyShareBounds = bounds
    }
  }

  const hasGroupVisibility = groupBannerVisible || groupBillVisible || shareTotalVisible || payMyShareVisible
  const positionBand: AndroidPlaceScreenPosition['positionBand'] = hasGroupVisibility
    ? 'group-banner'
    : menuActionCount > 0 && !hasTopHeaderLandmark
      ? 'menu'
      : hasTopHeaderLandmark
        ? 'top-header'
        : 'unknown'

  return {
    viewport,
    positionBand,
    visibleLandmarks,
    menuActionCount,
    menuActionBoundsRange: menuActionCount > 0 ? [minMenuTop, maxMenuBottom] : null,
    groupBannerVisible,
    groupBillVisible,
    groupErrorVisible,
    shareTotalVisible,
    shareTotalBounds,
    shareTotalMatchesExpected,
    payMyShareVisible,
    payMyShareEnabled,
    payMyShareBounds,
  }
}

export function sanitizeScrollGestures(
  gestures: ReadonlyArray<{
    at: number
    target: string
    viewport?: string
    from: { x: string, y: string }
    to: { x: string, y: string }
    screenIds: string[]
    startTargets: string[]
    endTargets: string[]
    screensAfter?: string[]
  }>,
  expectedGuestTotal: string,
): SanitizedScrollGesture[] {
  const normalizedGuestTotal = normalizedText(expectedGuestTotal)
  return gestures.slice(-30).map((gesture) => {
    const rawTarget = normalizedText(gesture.target)
    const target: SanitizedScrollGesture['target'] = rawTarget === normalizedGuestTotal
      ? 'guest-share-total'
      : rawTarget === 'Pay my share'
        ? 'pay-my-share'
        : rawTarget === 'Join the group order'
          ? 'join-group-order'
          : rawTarget.startsWith('native-menu-item-action-')
            ? 'menu-action'
            : rawTarget === 'native-group-submit'
              ? 'group-submit'
              : 'other'
    return {
      at: gesture.at,
      target,
      ...(gesture.viewport ? { viewport: gesture.viewport } : {}),
      from: gesture.from,
      to: gesture.to,
      screenIds: gesture.screenIds,
      startTargets: gesture.startTargets,
      endTargets: gesture.endTargets,
      ...(gesture.screensAfter ? { screensAfter: gesture.screensAfter } : {}),
    }
  })
}

export function buildAndroidGroupOrderDiagnostics(input: {
  phase: AndroidGroupOrderPhase
  stage: AndroidGroupOrderStage
  initialBillVerified: boolean
  postRestartVerified: boolean
  process: AndroidGroupOrderDiagnostics['process']
  invitations?: AndroidGroupOrderDiagnostics['invitations']
  checkpoints: AndroidGroupOrderDiagnostics['checkpoints']
  groupRefreshes: GroupRefreshObservation[]
  scrollGestures: SanitizedScrollGesture[]
}): AndroidGroupOrderDiagnostics {
  return {
    phase: input.phase,
    stage: input.stage,
    initialBillVerified: input.initialBillVerified,
    postRestartVerified: input.postRestartVerified,
    process: input.process,
    invitations: input.invitations,
    checkpoints: input.checkpoints,
    groupRefreshes: input.groupRefreshes.slice(-40),
    scrollGestures: input.scrollGestures.slice(-30),
  }
}
