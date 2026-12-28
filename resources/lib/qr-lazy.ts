/**
 * Generates an inline SVG QR code data URI while deferring `ts-qr-codes` (~45 KB)
 * until a share sheet or rescue pickup confirmation actually renders one.
 */
export async function loadQrDataUri(value: string): Promise<string> {
  const clean = String(value ?? '').trim()
  if (!clean)
    return ''
  try {
    const { toSvgDataUri } = await import('ts-qr-codes')
    return toSvgDataUri(clean, {
      margin: 1,
      size: 168,
    })
  }
  catch {
    return ''
  }
}
