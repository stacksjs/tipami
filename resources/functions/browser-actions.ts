/**
 * Browser UI actions extracted out of `.stx` templates so template scripts
 * remain free of bare `window.*` and `document.*` calls.
 */

export function printCurrentPage(): void {
  globalThis.print?.()
}

const KITCHEN_LARGE_TEXT_KEY = 'tipami.kitchen.largeText'

export function readKitchenLargeText(): boolean {
  try {
    return globalThis.localStorage?.getItem(KITCHEN_LARGE_TEXT_KEY) === '1'
  }
  catch {
    return false
  }
}

export function writeKitchenLargeText(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(KITCHEN_LARGE_TEXT_KEY, enabled ? '1' : '0')
  }
  catch {}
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

export async function copyPlainText(text: string): Promise<boolean> {
  try {
    const clipboard = globalThis.navigator?.clipboard
    if (!clipboard?.writeText || !text)
      return false
    await clipboard.writeText(text)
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

export interface PrintableKitchenSlip {
  businessName: string
  orderNumber: string
  orderType: string
  timeLabel?: string
  note?: string
  items: Array<{
    quantity: number
    name: string
    person?: string
    modifiers?: string[]
    notes?: string
  }>
}

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Print a clean 80mm-friendly kitchen order ticket in a hidden iframe so staff
 * can print a single order from any phone, tablet, or desktop without popup
 * blockers or printing the entire board.
 */
export function printKitchenSlip(slip: PrintableKitchenSlip): void {
  const doc = globalThis.document
  if (!doc?.body) {
    globalThis.print?.()
    return
  }

  const itemRows = slip.items.map((item) => {
    const mods = item.modifiers?.length
      ? `<div class="sub">${escapeHtml(item.modifiers.join(' · '))}</div>`
      : ''
    const note = item.notes
      ? `<div class="note">${escapeHtml(item.notes)}</div>`
      : ''
    const person = item.person
      ? ` <span class="tag">${escapeHtml(item.person)}</span>`
      : ''
    return `<li><strong>${item.quantity} x ${escapeHtml(item.name)}</strong>${person}${mods}${note}</li>`
  }).join('')

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(slip.orderNumber)}</title><style>
    @page { margin: 8mm; }
    body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #111; margin: 0; padding: 8px; max-width: 80mm; font-size: 14px; line-height: 1.4; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .meta { font-size: 13px; margin: 0 0 10px; border-bottom: 2px dashed #111; padding-bottom: 8px; }
    ul { list-style: none; padding: 0; margin: 0; }
    li { padding: 6px 0; border-bottom: 1px dotted #999; font-size: 15px; }
    .sub { font-size: 13px; margin-top: 2px; }
    .note { font-size: 13px; font-weight: 700; margin-top: 3px; }
    .tag { font-size: 12px; border: 1px solid #111; padding: 0 4px; }
    .order-note { margin-top: 10px; padding: 6px; border: 1px solid #111; font-weight: 700; }
  </style></head><body>
    <div class="meta">
      <div>${escapeHtml(slip.businessName)}</div>
      <h1>${escapeHtml(slip.orderNumber)}</h1>
      <div>${escapeHtml(slip.orderType)}${slip.timeLabel ? ` · ${escapeHtml(slip.timeLabel)}` : ''}</div>
    </div>
    <ul>${itemRows}</ul>
    ${slip.note ? `<div class="order-note">${escapeHtml(slip.note)}</div>` : ''}
  </body></html>`

  const iframe = doc.createElement('iframe')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.style.position = 'fixed'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  iframe.style.opacity = '0'
  doc.body.appendChild(iframe)

  const cleanup = () => {
    setTimeout(() => iframe.remove(), 1000)
  }

  const win = iframe.contentWindow
  const frameDoc = win?.document
  if (!win || !frameDoc) {
    iframe.remove()
    globalThis.print?.()
    return
  }

  frameDoc.open()
  frameDoc.write(html)
  frameDoc.close()
  win.focus?.()
  win.print?.()
  cleanup()
}
