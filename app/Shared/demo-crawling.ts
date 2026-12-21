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

/** Tipami's demo policy is one wildcard group with no crawler or path exceptions. */
export function blocksDemoCrawlers(source: string): boolean {
  let wildcard = false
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
      if (wildcard || value !== '*')
        return false
      wildcard = true
    }
    else if (field === 'disallow' && wildcard && value === '/') {
      blocked = true
    }
    else {
      return false
    }
  }
  return blocked
}
