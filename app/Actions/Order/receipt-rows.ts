import { createHash } from 'node:crypto'

/** Stable display keys for shared receipts. Keep order IDs and other diners' payment references private. */
export function receiptRowKey(kind: 'diner' | 'line' | 'item', uuid: string, number?: number): string {
  return createHash('sha256').update(`tipami:receipt:${kind}:${uuid}:${number ?? ''}`).digest('hex')
}
