import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { authToken, send, visitorToken } from '../functions/session'
import { readRescueConfirmation, rescueAttemptRejected } from './rescue-reservation'

const fallbackAttemptKeys = new Map<string, string>()

function readAttemptKey(key: string): string | null {
  try {
    return localStorage.getItem(key)
  }
  catch {
    return fallbackAttemptKeys.get(key) ?? null
  }
}

function writeAttemptKey(key: string, value: string): void {
  fallbackAttemptKeys.set(key, value)
  try {
    localStorage.setItem(key, value)
  }
  catch {}
}

function clearAttemptKey(key: string, expected: string): void {
  if (fallbackAttemptKeys.get(key) === expected)
    fallbackAttemptKeys.delete(key)
  try {
    if (localStorage.getItem(key) === expected)
      localStorage.removeItem(key)
  }
  catch {}
}

export async function reserveRescueBag(bagId: number) {
  const bearer = authToken()
  const scope = bytesToHex(sha256(utf8ToBytes(bearer ? `session:${bearer}` : `guest:${visitorToken()}`)))
  const key = `tipami.rescue:${scope}:${bagId}`
  const attemptKey = readAttemptKey(key) ?? crypto.randomUUID()
  writeAttemptKey(key, attemptKey)
  const response = await send(`/api/surplus/${bagId}/reserve`, { quantity: 1, attemptKey })
  const body = await response.json().catch(() => ({}))
  const confirmation = response.ok ? readRescueConfirmation(body) : null
  const rejected = rescueAttemptRejected(response.status)
  if (confirmation || rejected)
    clearAttemptKey(key, attemptKey)
  if (!confirmation && !rejected)
    throw new Error('The rescue reservation could not be confirmed.')
  return { confirmation, message: typeof body?.message === 'string' ? body.message : '' }
}
