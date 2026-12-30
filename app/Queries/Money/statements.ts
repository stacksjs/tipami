import { executeSql, sql } from '@stacksjs/database/runtime'
import { ledgerSettlement } from './settlement'
import type { SettlementStatus } from './settlement'

export type PartyType = 'business' | 'courier' | 'platform' | 'tax'

export interface Party {
  partyType: PartyType
  partyId: number
  name: string
}

export interface Balance extends Party {
  currency: string
  balanceCents: number
  pendingCents: number
}

/** Materialize once so SQLite does not recalculate settlement per output column. */
function partyLedger(partyType: PartyType, partyId: number) {
  return sql`
    SELECT ledger.*, ${ledgerSettlement} AS settlement
    FROM ledger_entries AS ledger
    WHERE ledger.party_type = ${partyType} AND ledger.party_id = ${partyId}
  `
}

export function partyBalances(partyType: PartyType, partyId: number) {
  return executeSql<{ currency: string, cents: number, pending: number }>(sql`
    WITH settled AS MATERIALIZED (${partyLedger(partyType, partyId)})
    SELECT lower(currency) AS currency,
      SUM(CASE WHEN settlement = 'available' THEN amount_cents ELSE 0 END) AS cents,
      SUM(CASE WHEN settlement = 'pending' THEN amount_cents ELSE 0 END) AS pending
    FROM settled
    GROUP BY lower(currency)
    ORDER BY lower(currency)
  `)
}

export function businessCurrency(partyId: number) {
  return executeSql<{ currency: string }>(sql`
    SELECT lower(markets.currency) AS currency
    FROM businesses JOIN markets ON markets.id = businesses.market_id
    WHERE businesses.id = ${partyId}
  `)
}

export function courierCurrencies(partyId: number) {
  return executeSql<{ currency: string }>(sql`
    SELECT DISTINCT lower(markets.currency) AS currency
    FROM courier_markets JOIN markets ON markets.id = courier_markets.market_id
    WHERE courier_markets.courier_id = ${partyId}
    ORDER BY currency
  `)
}

export function availableTotalsByKind(partyType: PartyType, partyId: number, currency: string) {
  return executeSql<{ kind: string, cents: number }>(sql`
    WITH settled AS MATERIALIZED (${partyLedger(partyType, partyId)})
    SELECT kind, SUM(amount_cents) AS cents
    FROM settled
    WHERE lower(currency) = ${currency} AND settlement = 'available'
    GROUP BY kind
  `)
}

export function statementEntries(partyType: PartyType, partyId: number, currency: string, limit: number, before?: number) {
  return executeSql<{
    id: number
    order_id: number | null
    order_type: string | null
    kind: string
    amount_cents: number
    description: string | null
    description_key: string | null
    created_at: unknown
    settlement: SettlementStatus
  }>(sql`
    WITH page AS (
      SELECT * FROM ledger_entries
      WHERE party_type = ${partyType} AND party_id = ${partyId} AND lower(currency) = ${currency} ${before === undefined ? sql`` : sql`AND id < ${before}`}
      ORDER BY id DESC LIMIT ${limit}
    )
    SELECT ledger.id, ledger.order_id, ledger.kind, ledger.amount_cents, ledger.description, ledger.description_key, ledger.created_at,
      ${ledgerSettlement} AS settlement, related_order.order_type
    FROM page AS ledger
    LEFT JOIN orders AS related_order ON related_order.id = ledger.order_id
    ORDER BY ledger.id DESC
  `)
}

export function allPartyBalances() {
  return executeSql<Omit<Balance, 'name'> & { name: string | null }>(sql`
    WITH settled AS MATERIALIZED (SELECT ledger.*, ${ledgerSettlement} AS settlement FROM ledger_entries AS ledger)
    SELECT ledger.party_type AS partyType, ledger.party_id AS partyId, lower(ledger.currency) AS currency,
      COALESCE(businesses.name, couriers.name) AS name,
      SUM(CASE WHEN settlement = 'available' THEN ledger.amount_cents ELSE 0 END) AS balanceCents,
      SUM(CASE WHEN settlement = 'pending' THEN ledger.amount_cents ELSE 0 END) AS pendingCents
    FROM settled AS ledger
    LEFT JOIN businesses ON ledger.party_type = 'business' AND businesses.id = ledger.party_id
    LEFT JOIN couriers ON ledger.party_type = 'courier' AND couriers.id = ledger.party_id
    GROUP BY ledger.party_type, ledger.party_id, lower(ledger.currency)
    ORDER BY lower(ledger.currency), balanceCents DESC, ledger.party_type, ledger.party_id
  `)
}
