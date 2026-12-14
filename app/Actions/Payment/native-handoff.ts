import type { NativePaymentGrant } from './checkout'
import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from '@stacksjs/config'

const lifetimeMs = 30 * 60 * 1000
const context = 'tipami:native-order-payment:v1'

export interface NativeGroupShareGrant {
  kind: 'group_share'
  groupCode: string
  shareUuid: string
  customerId: number
}

export type NativeHandoffGrant = NativePaymentGrant | NativeGroupShareGrant

type ExpiringGrant = (NativePaymentGrant | NativeGroupShareGrant) & {
  expiresAt: number
}

function signature(payload: string, key: string): Buffer {
  return createHmac('sha256', key).update(context).update('\0').update(payload).digest()
}

function verifyPayload(token: unknown, now: number): ExpiringGrant | null {
  const key = config.app?.key
  if (!key || typeof token !== 'string' || token.length > 512 || !/^[\w-]+\.[\w-]{43}$/.test(token))
    return null

  const [payload, encoded] = token.split('.') as [string, string]
  const supplied = Buffer.from(encoded, 'base64url')
  const expected = signature(payload, key)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    return null

  try {
    const grant = JSON.parse(Buffer.from(payload, 'base64url').toString()) as ExpiringGrant
    if (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now)
      return null
    return grant
  }
  catch {
    return null
  }
}

/** A bearer link scoped to one order or one group share and its existing buyer, for Stripe in the system browser. */
export function signNativePayment(grant: NativeHandoffGrant, now = Date.now()): string | null {
  const key = config.app?.key
  if (!key)
    return null
  const payload = Buffer.from(JSON.stringify({ ...grant, expiresAt: now + lifetimeMs })).toString('base64url')
  return `${payload}.${signature(payload, key).toString('base64url')}`
}

export function readNativePayment(token: unknown, now = Date.now()): NativePaymentGrant | null {
  const grant = verifyPayload(token, now)
  if (!grant || ('kind' in grant && grant.kind === 'group_share'))
    return null
  const orderGrant = grant as NativePaymentGrant & { expiresAt: number }
  if (!Number.isSafeInteger(orderGrant.orderId) || orderGrant.orderId < 1 || !Number.isSafeInteger(orderGrant.customerId) || orderGrant.customerId < 1
    || typeof orderGrant.uuid !== 'string' || !orderGrant.uuid)
    return null
  const change = typeof orderGrant.changeId === 'string' && /^[\w-]{1,64}$/.test(orderGrant.changeId)
    && typeof orderGrant.trackingToken === 'string' && /^[\w-]{1,128}$/.test(orderGrant.trackingToken)
    ? { trackingToken: orderGrant.trackingToken, changeId: orderGrant.changeId }
    : {}
  return { orderId: orderGrant.orderId, customerId: orderGrant.customerId, uuid: orderGrant.uuid, ...change }
}

export function readNativeGroupSharePayment(token: unknown, now = Date.now()): NativeGroupShareGrant | null {
  const grant = verifyPayload(token, now)
  if (!grant || !('kind' in grant) || grant.kind !== 'group_share')
    return null
  if (typeof grant.groupCode !== 'string' || !/^[a-z0-9]{20,40}$/i.test(grant.groupCode)
    || typeof grant.shareUuid !== 'string' || !/^[0-9a-f-]{36}$/i.test(grant.shareUuid)
    || !Number.isSafeInteger(grant.customerId) || grant.customerId < 1)
    return null
  return {
    kind: 'group_share',
    groupCode: grant.groupCode.toLowerCase(),
    shareUuid: grant.shareUuid,
    customerId: grant.customerId,
  }
}
