import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import type { Balance, Party, PartyType } from '../../Queries/Money/statements'
import { allPartyBalances, availableTotalsByKind, businessCurrency, courierCurrencies, partyBalances, statementEntries } from '../../Queries/Money/statements'
import type { Viewer } from '../Account/access'
import { mayActOn } from '../Account/demo-scope'
import { courierTransferSummary } from '../Courier/transfer'
import type { LedgerDescriptionKey } from './entry-description'
import { ledgerDescription, statementDescriptionKey } from './entry-description'
import type { SettlementStatus } from './settlement'

export type { Balance, PartyType } from '../../Queries/Money/statements'

export interface StatementLine {
  id: number
  orderId: number
  orderType: string | null
  kind: string
  amountCents: number
  description: string
  descriptionKey: LedgerDescriptionKey | null
  createdAt: unknown
  settlement: SettlementStatus
}

export interface Statement {
  party: Party
  currency: string
  currencies: string[]
  balanceCents: number
  paidOutCents: number
  outstandingCents: number
  pendingCents: number
  byKind: Record<string, number>
  courierTransfer?: Awaited<ReturnType<typeof courierTransferSummary>>
  lines: StatementLine[]
  nextCursor: string | null
}

type PayoutFailure = 'invalid' | 'party' | 'select_currency' | 'currency' | 'limit' | 'conflict' | 'demo_scope'
type PayoutResult = { ok: false, reason: PayoutFailure } | { ok: true, paidCents: number, currency: string }

export function ledgerCurrency(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z]{3}$/i.test(value) ? value.toLowerCase() : undefined
}

const statementPageSize = 50

export function statementCursor(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value))
    return undefined

  const cursor = Number(value)
  return Number.isSafeInteger(cursor) ? cursor : undefined
}

async function marketCurrencies(partyType: PartyType, partyId: number): Promise<string[]> {
  const rows = partyType === 'business'
    ? await businessCurrency(partyId)
    : partyType === 'courier'
      ? await courierCurrencies(partyId)
      : []

  return rows.length > 0 ? rows.map(row => row.currency) : ['usd']
}

export async function statementFor(
  partyType: PartyType,
  partyId: number,
  currency?: string,
  before?: number,
  options: { operator?: boolean } = {},
): Promise<Statement | null> {
  // Keep the selected currency, totals, and page on one ledger snapshot.
  return await db.transaction(async () => {
    const name = await partyName(partyType, partyId)
    if (name === null)
      return null

    const totals = await partyBalances(partyType, partyId)
    const currencies = totals.length > 0
      ? totals.map(row => row.currency)
      : await marketCurrencies(partyType, partyId)
    const selected = currency === undefined ? currencies[0]! : ledgerCurrency(currency)

    if (!selected || !currencies.includes(selected))
      return null

    const entries = await availableTotalsByKind(partyType, partyId, selected)

    const rows = await statementEntries(partyType, partyId, selected, statementPageSize + 1, before)

    const byKind = Object.fromEntries(entries.map(row => [row.kind, row.cents]))
    const selectedBalance = totals.find(row => row.currency === selected)
    const balanceCents = selectedBalance?.cents ?? 0

    return {
      party: { partyType, partyId, name },
      currency: selected,
      currencies,
      balanceCents,
      paidOutCents: byKind.payout ? -byKind.payout : 0,
      outstandingCents: balanceCents,
      pendingCents: selectedBalance?.pending ?? 0,
      byKind,
      ...(partyType === 'courier' && partyId > 0 ? { courierTransfer: await courierTransferSummary(partyId, selected, { reviewDetail: options.operator === true }) } : {}),
      lines: rows.slice(0, statementPageSize).map(row => ({
        id: row.id,
        orderId: row.order_id ?? 0,
        orderType: row.order_type,
        kind: row.kind,
        amountCents: row.amount_cents,
        description: row.description ?? '',
        descriptionKey: statementDescriptionKey(row),
        createdAt: row.created_at,
        settlement: row.settlement,
      })),
      nextCursor: rows.length > statementPageSize ? String(rows[statementPageSize - 1]!.id) : null,
    }
  })
}

/** Record a demo payout in the named currency as a negative ledger entry. */
export async function recordPayout(
  partyType: 'business' | 'courier',
  partyId: number,
  amountCents: number,
  options: { currency?: string, requestId?: string, operator?: Viewer | null } = {},
): Promise<PayoutResult> {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0)
    return { ok: false, reason: 'invalid' }

  if (!Number.isSafeInteger(partyId) || partyId <= 0)
    return { ok: false, reason: 'party' }

  // The public demo operator pays out only the demo's own parties.
  if (options.operator !== undefined && !await mayActOn(options.operator, partyType === 'business'
    ? { business: partyId, money: true }
    : { courier: partyId, money: true }))
    return { ok: false, reason: 'demo_scope' }

  const selected = ledgerCurrency(options.currency)
  if (options.currency !== undefined && !selected)
    return { ok: false, reason: 'currency' }

  const id = options.requestId?.toLowerCase()
  if (id !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))
    return { ok: false, reason: 'invalid' }

  return await db.transaction(async () => {
    if (id) {
      const existing = await db.selectFrom('ledger_entries')
        .where('uuid', '=', id)
        .select(['party_type', 'party_id', 'kind', 'amount_cents', 'currency'])
        .executeTakeFirst() as { party_type: string, party_id: number, kind: string, amount_cents: number, currency: string } | undefined

      if (existing) {
        if (existing.kind !== 'payout' || existing.party_type !== partyType || existing.party_id !== partyId
          || existing.amount_cents !== -amountCents || (selected && existing.currency !== selected))
          return { ok: false, reason: 'conflict' }

        return { ok: true, paidCents: amountCents, currency: existing.currency }
      }
    }

    if (await partyName(partyType, partyId) === null)
      return { ok: false, reason: 'party' }

    const balances = await partyBalances(partyType, partyId)
    if (!selected && balances.length > 1)
      return { ok: false, reason: 'select_currency' }

    const balance = selected ? balances.find(row => row.currency === selected) : balances[0]
    if (selected && !balance)
      return { ok: false, reason: 'currency' }

    if (!balance || amountCents > balance.cents)
      return { ok: false, reason: 'limit' }

    await db.insertInto('ledger_entries').values({
      uuid: id ?? crypto.randomUUID(),
      order_id: null,
      party_type: partyType,
      party_id: partyId,
      kind: 'payout',
      amount_cents: -amountCents,
      currency: balance.currency,
      ...ledgerDescription('demo_payout'),
      external_reference: '',
    }).execute()

    return { ok: true, paidCents: amountCents, currency: balance.currency }
  }, sqliteWriteOptions())
}

export async function outstandingBalances(): Promise<Balance[]> {
  const rows = await allPartyBalances()

  return rows.map(row => ({
    ...row,
    name: specialPartyName(row.partyType, row.partyId) ?? row.name ?? `#${row.partyId}`,
  }))
}

function specialPartyName(partyType: PartyType, partyId: number): string | undefined {
  if (partyType === 'platform')
    return 'Tipami'

  if (partyType === 'tax')
    return 'Sales tax held for remittance'

  if (partyType === 'courier' && partyId === 0)
    return 'Awaiting a courier'
}

async function partyName(partyType: PartyType, partyId: number): Promise<string | null> {
  const special = specialPartyName(partyType, partyId)
  if (special)
    return special

  const table = partyType === 'business' ? 'businesses' : 'couriers'
  const row = await db.selectFrom(table)
    .where('id', '=', partyId)
    .select('name')
    .executeTakeFirst()

  return row?.name ? String(row.name) : null
}
