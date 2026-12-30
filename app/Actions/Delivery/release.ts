import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { type Assignment, recoverableAssignments, previousAssignmentRelease, recoverableAssignment, acceptedRouteOffer } from '../../Queries/Delivery/release'
import { offerReadyDeliveries } from './dispatch'

export async function unstartedAssignments(): Promise<Array<Omit<Assignment, 'pickupId' | 'courierId'>>> {
  const rows = await recoverableAssignments()
  return rows.map(({ routeId, orderId, courierName, businessName, marketId, assignedAt }) => ({ routeId, orderId, courierName, businessName, marketId, assignedAt }))
}

type ReleaseResult = { ok: true, orderId: number } | { ok: false, reason: 'reason' | 'unavailable' }

export async function releaseAssignment(routeId: number, userId: number, input: unknown): Promise<ReleaseResult> {
  const reason = typeof input === 'string' ? input.trim() : ''
  if (!reason || reason.length > 240)
    return { ok: false, reason: 'reason' }

  return await db.transaction(async () => {
    const [prior] = await previousAssignmentRelease(routeId)
    if (prior)
      return prior.reason === reason ? { ok: true, orderId: prior.orderId } : { ok: false, reason: 'unavailable' }

    const [current] = await recoverableAssignment(routeId)
    if (!current)
      return { ok: false, reason: 'unavailable' }

    const [offer] = await acceptedRouteOffer(current.orderId, current.courierId, routeId)

    await db.insertInto('delivery_assignment_releases').values({
      delivery_route_id: routeId, delivery_stop_id: current.pickupId, delivery_offer_id: offer?.id ?? null, user_id: userId, reason,
    }).execute()
    const now = new Date().toISOString()
    await db.updateTable('delivery_stops').set({ status: 'skipped', updated_at: now }).where('delivery_route_id', '=', routeId).execute()
    await db.updateTable('delivery_routes').set({ status: 'cancelled', completed_at: now, updated_at: now }).where('id', '=', routeId).execute()
    await db.updateTable('ledger_entries').set({ party_id: 0 }).where('order_id', '=', current.orderId)
      .where('party_type', '=', 'courier').where('kind', 'in', ['delivery_fee', 'tip', 'tax_withheld']).execute()

    // Reverse any peak-demand incentive awarded to the releasing courier so bonuses never compound across reassignments.
    const releasedIncentives = await db.selectFrom('ledger_entries')
      .where('order_id', '=', current.orderId)
      .where('party_type', '=', 'courier')
      .where('party_id', '=', current.courierId)
      .where('external_reference', 'like', 'peak-incentive:offer:%')
      .select(['id', 'amount_cents', 'currency', 'external_reference'])
      .execute() as Array<{ id: number, amount_cents: number, currency: string, external_reference: string }>
    for (const incentive of releasedIncentives) {
      if (Number(incentive.amount_cents) <= 0)
        continue
      await db.insertInto('ledger_entries').values([
        {
          uuid: crypto.randomUUID(),
          order_id: current.orderId,
          party_type: 'courier',
          party_id: current.courierId,
          kind: 'adjustment',
          amount_cents: -Math.abs(Number(incentive.amount_cents)),
          currency: String(incentive.currency ?? 'usd'),
          description: 'Released assignment peak bonus reversal',
          external_reference: `peak-incentive-reversal:${incentive.id}`,
        },
        {
          uuid: crypto.randomUUID(),
          order_id: current.orderId,
          party_type: 'platform',
          party_id: 0,
          kind: 'adjustment',
          amount_cents: Math.abs(Number(incentive.amount_cents)),
          currency: String(incentive.currency ?? 'usd'),
          description: 'Released assignment peak subsidy reversal',
          external_reference: `peak-incentive-offset-reversal:${incentive.id}`,
        },
      ] as never).execute()
    }

    const remainingRoute = await db.selectFrom('delivery_routes').where('courier_id', '=', current.courierId)
      .where('status', 'in', ['planned', 'active']).select('id').executeTakeFirst()
    if (!remainingRoute) {
      await db.updateTable('couriers').set({ status: 'active' }).where('id', '=', current.courierId)
        .where('status', '=', 'on_delivery').execute()
    }

    await db.insertInto('delivery_retries').values({
      delivery_stop_id: current.pickupId, user_id: userId, confirmation: 'pickup_ready', round: 1,
    }).execute()
    await offerReadyDeliveries(current.orderId)
    return { ok: true, orderId: current.orderId }
  }, sqliteWriteOptions())
}
