import { escapeHtml as escapeTemplateHtml } from '@stacksjs/email'

/**
 * Whether mail to this address can reach a person.
 *
 * The reserved TLDs (RFC 2606: `.invalid`, `.test`, `.example`) are what the
 * demo's own people and every seeded reviewer use, so a send to one is a send
 * to nobody that still costs a bounce.
 */
export function isDeliverableEmail(address: string): boolean {
  const clean = address.trim().toLowerCase()
  if (!clean || !clean.includes('@'))
    return false
  return !clean.endsWith('.invalid') && !clean.endsWith('.test') && !clean.endsWith('.example')
}

/** The framework's mail escaping, for a value that may be missing at runtime. */
export function escapeHtml(text: string): string {
  return escapeTemplateHtml(String(text ?? ''))
}
