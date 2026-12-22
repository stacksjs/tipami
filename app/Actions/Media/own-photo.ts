import { config } from '@stacksjs/config'

/**
 * The only photo addresses the app shows: its own uploads and its own artwork.
 *
 * A picture on somebody else's server tells that server about every visitor
 * who opens the page, and it can be swapped after anybody has looked at it. An
 * address on this site is kept as its path, so it works on every host the app
 * is served from.
 */
const OWN_PATHS = /^\/(?:api\/media\/(?:businesses|reviews)\/[\w-]+|images\/[\w./-]+)$/

export function ownPhotoPath(raw: unknown): string {
  const value = String(raw ?? '').trim()
  if (!value || value.length > 500 || value.includes('..'))
    return ''
  if (value.startsWith('/'))
    return OWN_PATHS.test(value) ? value : ''
  try {
    const url = new URL(value)
    return ownHosts().has(url.host) && OWN_PATHS.test(url.pathname) ? url.pathname : ''
  }
  catch {
    return ''
  }
}

function ownHosts(): Set<string> {
  const configured = String(config.app?.url ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  return new Set(['tipami.org', 'www.tipami.org', configured].filter(Boolean))
}
