/**
 * Browser UI actions extracted out of `.stx` templates so template scripts
 * remain free of bare `window.*` and `document.*` calls.
 */

export function printCurrentPage(): void {
  globalThis.print?.()
}

export function isPageVisible(): boolean {
  return globalThis.document?.visibilityState === 'visible'
}

export async function copyBrowserLink(path: string): Promise<boolean> {
  try {
    const clipboard = globalThis.navigator?.clipboard
    const origin = globalThis.location?.origin
    if (!clipboard?.writeText || !origin)
      return false
    await clipboard.writeText(new URL(path, origin).href)
    return true
  }
  catch {
    return false
  }
}

export function toggleFullscreenById(id: string): void {
  const doc = globalThis.document
  if (!doc)
    return
  const el = doc.getElementById(id)
  if (!el)
    return
  if (doc.fullscreenElement)
    void doc.exitFullscreen?.()
  else
    void el.requestFullscreen?.()
}
