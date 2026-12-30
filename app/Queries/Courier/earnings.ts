import { executeSql, sql } from '@stacksjs/database/runtime'
import { completedDropoff, ledgerSettlement } from '../Money/settlement'
import type { TransferFunding } from '../../Actions/Payment/wallet-transfer-provider'

export function courierCurrencies(courierId: number) {
  return executeSql<{ currency: string }>(sql`
    SELECT DISTINCT markets.currency
    FROM courier_markets
    JOIN markets ON markets.id = courier_markets.market_id
    WHERE courier_markets.courier_id = ${courierId}
  `)
}

export function settledCourierEarnings(courierId: number) {
  return executeSql<{ currency: string, feeCents: number, tipCents: number }>(sql`
    WITH settled AS (
      SELECT lower(ledger.currency) AS currency, ledger.kind, ledger.amount_cents, ${ledgerSettlement} AS settlement
      FROM ledger_entries AS ledger
      WHERE ledger.party_type = 'courier' AND ledger.party_id = ${courierId}
        AND ledger.kind IN ('delivery_fee', 'tip', 'tax_withheld')
    )
    SELECT currency,
      SUM(CASE WHEN kind IN ('delivery_fee', 'tax_withheld') AND settlement = 'available' THEN amount_cents ELSE 0 END) AS feeCents,
      SUM(CASE WHEN kind = 'tip' AND settlement = 'available' THEN amount_cents ELSE 0 END) AS tipCents
    FROM settled
    GROUP BY currency
  `)
}

export function courierDeliveryCount(courierId: number) {
  return executeSql<{ deliveries: number }>(sql`
    SELECT COUNT(DISTINCT dropoff.order_id) AS deliveries
    FROM delivery_stops AS dropoff
    JOIN delivery_routes AS route ON route.id = dropoff.delivery_route_id
    JOIN orders ON orders.id = dropoff.order_id
    WHERE route.courier_id = ${courierId} AND ${completedDropoff}
  `)
}

export function transferableEarnings(courierId: number, currency: string) {
  return executeSql<{ cents: number }>(sql`
    SELECT COALESCE(SUM(CASE
      WHEN settlement <> 'available' THEN 0
      WHEN amount_cents < 0 THEN amount_cents
      WHEN kind IN ('delivery_fee', 'tip') AND EXISTS (
        SELECT 1 FROM orders WHERE orders.id = earned.order_id AND orders.requires_checkout_payment = 1
      ) THEN amount_cents
      ELSE 0
    END), 0) AS cents
    FROM (
      SELECT ledger.*, ${ledgerSettlement} AS settlement FROM ledger_entries AS ledger
      WHERE ledger.party_type = 'courier' AND ledger.party_id = ${courierId} AND lower(ledger.currency) = ${currency}
    ) AS earned
  `)
}

export function courierStripeTransferTotals(courierId: number) {
  return executeSql<{ currency: TransferFunding['currency'], pendingCents: number, sentCents: number }>(sql`
    SELECT currency,
      SUM(CASE WHEN stripe_transfer_id IS NULL THEN amount_cents ELSE 0 END) AS pendingCents,
      SUM(CASE WHEN stripe_transfer_id IS NOT NULL THEN amount_cents ELSE 0 END) AS sentCents
    FROM courier_transfers WHERE courier_id = ${courierId} AND withdrawn_at IS NULL GROUP BY currency ORDER BY currency
  `)
}
