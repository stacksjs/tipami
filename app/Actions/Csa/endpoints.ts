import type { RouteRequest } from '../Request/route-request'
import { response } from '@stacksjs/router'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import type { CsaMembershipAction } from '../../Validators/CsaAction'
import { stripeMode } from '../Payment/stripe-mode'
import { currentLocale, t } from '../Locale/translate'
import { beginShareCheckout, shareBillingConfigured, shareCheckoutStatus } from './billing'
import { changeBilledMembership } from './billing-state'
import { join, membershipsFor, plansFor, setMembershipState, updateMembershipAddress } from './membership'
import { signedInUserId, visitorOf } from '../Request/identity'
import { privateNoStore } from '../Request/replies'

/**
 * CSA shares.
 *
 * A farm's plans are public. Memberships belong to the buyer.
 */
export async function getCsaPlansForBusiness(request: any) {
  const plans = await plansFor(String(request?.getParam?.('slug') ?? ''))
  const testCheckout = shareBillingConfigured()
  // `testCheckout` says Stripe checkout is configured; `paymentMode` says whether it moves real money.
  const paymentMode = stripeMode()
  return response.json({ data: plans.map(plan => ({ ...plan, testCheckout, paymentMode })) })
}

export async function postCsaJoin(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}

  const input = {
    planId: Number(body?.planId ?? 0),
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    name: String(body?.name ?? 'Guest'),
    fulfilment: body?.fulfilment === 'delivery' ? 'delivery' : 'pickup',
    deliveryAddressId: Number(body?.deliveryAddressId) || undefined,
    deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
    note: String(body?.note ?? ''),
  } as const

  if (shareBillingConfigured()) {
    const result = await beginShareCheckout(input, currentLocale())
    return Response.json(result.checkoutUrl ? { data: { checkoutUrl: result.checkoutUrl } } : { message: result.reason }, {
      status: result.status, headers: privateNoStore,
    })
  }

  const result = await join(input)
  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { subscriptionId: result.subscriptionId, nextBoxAt: result.nextBoxAt } }, 201)
}

export async function getCsaCheckout(request: any) {
  const status = await shareCheckoutStatus(String(request?.getParam?.('checkoutId') ?? ''), visitorOf(request), await signedInUserId(request))
  return Response.json(status ? { data: status } : { message: t('shares.request_failed') }, {
    status: status ? 200 : 404, headers: privateNoStore,
  })
}

export async function postCsaMineAddress(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const result = await updateMembershipAddress(Number(request?.getParam?.('id') ?? 0), {
    visitorToken: visitorOf(request),
    userId: await signedInUserId(request),
    deliveryAddressId: Number(body?.deliveryAddressId) || undefined,
    deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
  })
  const headers = { 'Cache-Control': 'private, no-store' }
  return result.ok
    ? Response.json({ data: { ok: true } }, { headers })
    : Response.json({ message: result.reason }, { status: 422, headers })
}

export async function postCsaMembershipAction(request: any) {
  const body = typeof request?.all === 'function' ? await request.all() : request?.body ?? {}
  const id = Number(request?.getParam?.('id') ?? 0)
  const actionCheck = await validateActionPayload(
    { action: request?.getParam?.('action') },
    { action: 'csa-action' },
  )
  if (!actionCheck.valid)
    return response.json({ message: t('shares.request_failed') }, 422)
  const action = actionCheck.validated.action as CsaMembershipAction
  const visitor = visitorOf(request)
  const user = await signedInUserId(request)
  const until = String(body?.until ?? '')
  const result = await changeBilledMembership(id, visitor, user, action, until)
    ?? await setMembershipState(id, visitor, action, until, user)

  if (!result.ok)
    return response.json({ message: result.reason }, 422)

  return response.json({ data: { status: result.status, nextBoxAt: result.nextBoxAt } })
}

export async function getMyMemberships(request: RouteRequest<'/csa/mine'>) {
  const data = await membershipsFor(visitorOf(request), await signedInUserId(request))
  return Response.json({ data }, { headers: privateNoStore })
}
