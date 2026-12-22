/** Check the shared STX head or the HTML it served, ignoring template comments. */
export async function hasDemoRobotsMeta(html: string): Promise<boolean> {
  let present = false
  const rewriter = new HTMLRewriter().on('meta[name]', {
    element(tag) {
      if (tag.getAttribute('name')?.trim().toLowerCase() !== 'robots')
        return
      const directives = (tag.getAttribute('content') ?? '').toLowerCase().split(/[,\s]+/)
      if (directives.includes('noindex') && directives.includes('nofollow'))
        present = true
    },
  })
  await rewriter.transform(new Response(html.replace(/\{\{--[\s\S]*?--\}\}/g, ''))).text()
  return present
}

/** Search engines that drop a page on `noindex`, and so have to be let in to read it. */
const NOINDEX_ENGINES = new Set(['googlebot', 'bingbot', 'duckduckbot', 'applebot', 'yandexbot', 'slurp'])

/**
 * Tipami's demo policy: every crawler is kept off the whole site, except the
 * search engines above, which may read pages (all of them `noindex`) but not
 * the API. Any other exception fails.
 */
export function blocksDemoCrawlers(source: string): boolean {
  let agents: string[] = []
  let inRules = false
  let blocked = false
  for (const line of source.split(/\r?\n/)) {
    const rule = line.split('#', 1)[0]!.trim()
    if (!rule)
      continue
    const separator = rule.indexOf(':')
    if (separator < 0)
      return false
    const field = rule.slice(0, separator).trim().toLowerCase()
    const value = rule.slice(separator + 1).trim()
    if (field === 'user-agent') {
      if (inRules)
        agents = []
      inRules = false
      agents.push(value.toLowerCase())
    }
    else if (field === 'disallow' && agents.length > 0) {
      inRules = true
      if (agents.length === 1 && agents[0] === '*' && value === '/')
        blocked = true
      else if (value !== '/api/' || !agents.every(agent => NOINDEX_ENGINES.has(agent)))
        return false
    }
    else {
      return false
    }
  }
  // A group that names an engine and then says nothing would let it in everywhere.
  return blocked && inRules
}
