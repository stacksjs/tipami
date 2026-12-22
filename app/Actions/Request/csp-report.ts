import { log } from '@stacksjs/logging'

/**
 * `POST /api/csp-report`: what the page policy in `config/server.ts` would have
 * blocked.
 *
 * Browsers send one report per violation per page view, and anybody can send
 * one by hand, so each different violation is logged once per process and the
 * number remembered is bounded. Only the directive and the blocked origin are
 * kept: a report also names the page, whose address can hold an order's
 * tracking code.
 */
const MAX_BYTES = 16 * 1024
const MAX_REMEMBERED = 200
const seen = new Set<string>()

interface Violation { directive: string, blocked: string }

function origin(value: unknown): string {
  const text = String(value ?? '').slice(0, 512)
  try {
    const url = new URL(text)
    return url.origin === 'null' ? url.protocol : url.origin
  }
  catch {
    // 'inline', 'eval' and the like are words rather than addresses.
    return /^[a-z-]{1,40}$/i.test(text) ? text : 'unknown'
  }
}

export function violationsIn(parsed: unknown): Violation[] {
  const entries = Array.isArray(parsed) ? parsed.slice(0, 10) : [parsed]
  return entries.flatMap((entry) => {
    const body = (entry as any)?.['csp-report'] ?? (entry as any)?.body
    if (!body || typeof body !== 'object')
      return []
    const directive = String(body['effective-directive'] ?? body.effectiveDirective ?? body['violated-directive'] ?? '').split(' ')[0]!.toLowerCase()
    return /^[a-z-]{3,40}$/.test(directive) ? [{ directive, blocked: origin(body['blocked-uri'] ?? body.blockedURL) }] : []
  })
}

export async function postCspReport(request: Request): Promise<Response> {
  const text = Number(request.headers.get('content-length') ?? 0) <= MAX_BYTES ? await request.text().catch(() => '') : ''
  let parsed: unknown = null
  try {
    parsed = text.length <= MAX_BYTES ? JSON.parse(text) : null
  }
  catch {}
  for (const violation of violationsIn(parsed)) {
    const key = `${violation.directive} ${violation.blocked}`
    if (seen.has(key) || seen.size >= MAX_REMEMBERED)
      continue
    seen.add(key)
    log.warn(`[csp] a page would have been blocked from loading: ${key}`)
  }
  return new Response(null, { status: 204 })
}
