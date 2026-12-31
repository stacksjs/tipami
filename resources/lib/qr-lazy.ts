/**
 * Generates an inline SVG Tipami-branded QR code data URI while deferring
 * `ts-qr-codes` (~45 KB) until a share sheet or rescue pickup confirmation
 * actually renders one.
 */
export async function loadQrDataUri(value: string): Promise<string> {
  const clean = String(value ?? '').trim()
  if (!clean)
    return ''
  try {
    const { tipamiQrDataUri } = await import('../../app/Shared/tipami-qr')
    return tipamiQrDataUri(clean, {
      margin: 2,
      size: 168,
    })
  }
  catch {
    return ''
  }
}
