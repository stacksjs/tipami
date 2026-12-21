import type { AndroidNode } from '../acceptance/android-horizontal-scroll'
import { describe, expect, it } from 'bun:test'
import { GROUP_LOAD_HEADER, groupLoadHeaders, parseGroupLoad } from '../../resources/lib/native-group-resume'
import {
  buildAndroidGroupOrderDiagnostics,
  classifyGroupRefreshEndpoint,
  sanitizeScrollGestures,
  summarizeAndroidPlaceScreenPosition,
  summarizeGroupRefreshPayload,
} from '../acceptance/android-group-order-diagnostics'
import { guestTotal } from '../acceptance/group-order-fixture'

describe('Android group order diagnostics (#325)', () => {
  const firstCode = 'secretfirstgroupcode123456'
  const secondCode = 'secretsecondgroupcode789012'
  const firstPath = `/api/groups/${firstCode}`
  const secondPath = `/api/groups/${secondCode}`

  it('classifies group refresh endpoints without retaining invitation codes', () => {
    expect(classifyGroupRefreshEndpoint(firstPath, firstPath, secondPath)).toBe('first-group')
    expect(classifyGroupRefreshEndpoint(secondPath, firstPath, secondPath)).toBe('second-group')
    expect(classifyGroupRefreshEndpoint(`${secondPath}/split/mine`, firstPath, secondPath)).toBe('second-group-split-mine')
    expect(classifyGroupRefreshEndpoint(`${secondPath}/lines`, firstPath, secondPath)).toBe('second-group-lines')
    expect(classifyGroupRefreshEndpoint('/api/businesses/nonna-pia/menu', firstPath, secondPath)).toBeNull()
  })

  it('summarizes group refresh and private guest bill payloads without leaking secrets', () => {
    const groupPayload = {
      data: {
        code: secondCode,
        status: 'locked',
        split: true,
        myName: 'Benny',
        hostName: 'Clara',
        members: [
          { name: 'Clara', mine: false, lines: [{ productId: 1, quantity: 2 }] },
          { name: 'Benny', mine: true, lines: [{ productId: 1, quantity: 1 }] },
        ],
      },
    }
    const groupSummary = summarizeGroupRefreshPayload('second-group', groupPayload)
    expect(groupSummary).toEqual({
      groupStatus: 'locked',
      split: true,
      memberCount: 2,
      hasMyName: true,
    })
    const serializedGroup = JSON.stringify(groupSummary)
    expect(serializedGroup).not.toContain(secondCode)
    expect(serializedGroup).not.toContain('Benny')
    expect(serializedGroup).not.toContain('Clara')

    const billPayload = {
      data: {
        status: 'locked',
        isHost: false,
        trackingToken: 'secret-tracking-token',
        share: {
          uuid: 'share-uuid-secret-1234',
          status: 'pending',
          amountCents: 859,
          memberName: 'Benny',
        },
        items: [{ name: 'Rigatoni', quantity: 1, totalCents: 699 }],
        receipt: { reference: 'receipt-secret-9999' },
      },
    }
    const billSummary = summarizeGroupRefreshPayload('second-group-split-mine', billPayload)
    expect(billSummary).toEqual({
      billStatus: 'locked',
      isHost: false,
      hasShare: true,
      shareStatus: 'pending',
      shareAmountCents: 859,
      itemCount: 1,
    })
    const serializedBill = JSON.stringify(billSummary)
    expect(serializedBill).not.toContain('secret-tracking-token')
    expect(serializedBill).not.toContain('share-uuid-secret-1234')
    expect(serializedBill).not.toContain('receipt-secret-9999')
    expect(serializedBill).not.toContain('Benny')
  })

  it('detects top-header position when the restaurant header and story are visible without the guest bill', () => {
    const nodes: AndroidNode[] = [
      { 'resource-id': 'native-place-scroll', 'bounds': '[0,120][1080,2340]' },
      { 'resource-id': 'native-place-story', 'bounds': '[40,680][1040,1240]' },
      { 'resource-id': 'native-place-quick-split', 'bounds': '[40,1280][1040,1450]' },
      { 'resource-id': 'native-place-tabs', 'bounds': '[40,1500][1040,1620]' },
    ]
    const position = summarizeAndroidPlaceScreenPosition(nodes, guestTotal)
    expect(position.positionBand).toBe('top-header')
    expect(position.viewport).toEqual([0, 120, 1080, 2340])
    expect(position.groupBannerVisible).toBe(false)
    expect(position.shareTotalVisible).toBe(false)
    expect(position.shareTotalMatchesExpected).toBe(false)
    expect(position.payMyShareVisible).toBe(false)
  })

  it('verifies exact guest share amount and Pay my share button when group banner is visible', () => {
    const nodes: AndroidNode[] = [
      { 'resource-id': 'native-place-scroll', 'bounds': '[0,120][1080,2340]' },
      { 'resource-id': 'native-group-banner', 'bounds': '[40,420][1040,1480]' },
      { 'resource-id': 'native-group-bill', 'bounds': '[64,520][1016,1380]' },
      { 'resource-id': 'native-share-total', 'text': guestTotal, 'bounds': '[64,640][620,710]' },
      { 'resource-id': 'native-share-pay', 'text': 'Pay my share', 'enabled': 'true', 'bounds': '[64,1120][1016,1250]' },
    ]
    const position = summarizeAndroidPlaceScreenPosition(nodes, guestTotal)
    expect(position.positionBand).toBe('group-banner')
    expect(position.groupBannerVisible).toBe(true)
    expect(position.groupBillVisible).toBe(true)
    expect(position.shareTotalVisible).toBe(true)
    expect(position.shareTotalMatchesExpected).toBe(true)
    expect(position.payMyShareVisible).toBe(true)
    expect(position.payMyShareEnabled).toBe(true)
  })

  it('flags mismatched guest amount when share total displays an unexpected figure', () => {
    const nodes: AndroidNode[] = [
      { 'resource-id': 'native-place-scroll', 'bounds': '[0,120][1080,2340]' },
      { 'resource-id': 'native-group-banner', 'bounds': '[40,420][1040,1480]' },
      { 'resource-id': 'native-share-total', 'text': 'Your share · €0.00', 'bounds': '[64,640][620,710]' },
    ]
    const position = summarizeAndroidPlaceScreenPosition(nodes, guestTotal)
    expect(position.shareTotalVisible).toBe(true)
    expect(position.shareTotalMatchesExpected).toBe(false)
  })

  it('detects menu position when scrolled down past header landmarks', () => {
    const nodes: AndroidNode[] = [
      { 'resource-id': 'native-place-scroll', 'bounds': '[0,120][1080,2340]' },
      { 'resource-id': 'native-menu-item-action-11', 'bounds': '[820,400][1020,510]' },
      { 'resource-id': 'native-menu-item-action-12', 'bounds': '[820,900][1020,1010]' },
    ]
    const position = summarizeAndroidPlaceScreenPosition(nodes, guestTotal)
    expect(position.positionBand).toBe('menu')
    expect(position.menuActionCount).toBe(2)
    expect(position.menuActionBoundsRange).toEqual([400, 1010])
  })

  it('distinguishes initial-bill from post-restart failures and sanitizes scroll gesture targets', () => {
    const gestures = sanitizeScrollGestures([
      {
        at: 1000,
        target: guestTotal,
        viewport: 'native-place-scroll',
        from: { x: '540', y: '800' },
        to: { x: '540', y: '1600' },
        screenIds: ['native-place-scroll'],
        startTargets: ['native-place-scroll'],
        endTargets: ['native-place-scroll'],
      },
      {
        at: 2000,
        target: `places/nonna-pia?group=${secondCode}`,
        viewport: 'native-place-scroll',
        from: { x: '540', y: '1600' },
        to: { x: '540', y: '800' },
        screenIds: ['native-place-scroll'],
        startTargets: ['native-place-scroll'],
        endTargets: ['native-place-scroll'],
      },
    ], guestTotal)

    expect(gestures[0]?.target).toBe('guest-share-total')
    expect(gestures[1]?.target).toBe('other')

    const initialFailure = buildAndroidGroupOrderDiagnostics({
      phase: 'initial-bill',
      stage: 'initial-guest-share',
      initialBillVerified: false,
      postRestartVerified: false,
      process: 'unknown',
      checkpoints: {},
      groupRefreshes: [],
      scrollGestures: gestures,
    })
    expect(initialFailure.phase).toBe('initial-bill')
    expect(initialFailure.initialBillVerified).toBe(false)
    expect(JSON.stringify(initialFailure)).not.toContain(secondCode)

    const postRestartFailure = buildAndroidGroupOrderDiagnostics({
      phase: 'post-restart',
      stage: 'post-restart-guest-share',
      initialBillVerified: true,
      postRestartVerified: false,
      process: 'restarted',
      checkpoints: {},
      groupRefreshes: [],
      scrollGestures: gestures,
    })
    expect(postRestartFailure.phase).toBe('post-restart')
    expect(postRestartFailure.initialBillVerified).toBe(true)
    expect(postRestartFailure.postRestartVerified).toBe(false)
  })
})

describe('Android invitation timing (#314)', () => {
  it('only sends relative load times to a local acceptance relay', () => {
    for (const origin of ['http://localhost:17227', 'http://127.0.0.1:17227']) {
      const headers = groupLoadHeaders(origin, 7, 34, 42)
      expect(parseGroupLoad(headers?.[GROUP_LOAD_HEADER])).toEqual({ basketMs: 7, restaurantMs: 34, readyMs: 42 })
    }
    for (const origin of ['https://tipami.org', 'http://localhost.example.org', 'http://127.0.0.1@outside.test'])
      expect(groupLoadHeaders(origin, 7, 34, 42)).toBeUndefined()
  })

  it('never copies untrusted timing text or impossible phase order into evidence', () => {
    expect(parseGroupLoad('0,5,5')).toEqual({ basketMs: 0, restaurantMs: 5, readyMs: 5 })
    for (const value of [null, undefined, '', '0,5,4', '6,1,3', '1,2,4,secret', 'secret,2,3', '-1,3,4', '1,3,1234567890123'])
      expect(parseGroupLoad(value)).toBeNull()
  })
})
