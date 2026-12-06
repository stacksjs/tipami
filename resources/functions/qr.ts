import { toSvgDataUri } from 'ts-qr-codes'

/**
 * Generates an inline SVG data URI for any pickup code or share URL so web
 * screens can render scannable QR codes without raw HTML injection.
 */
export function qrDataUri(value: string): string {
  const clean = String(value ?? '').trim()
  if (!clean)
    return ''
  try {
    return toSvgDataUri(clean, {
      margin: 1,
      size: 168,
    })
  }
  catch {
    return ''
  }
}
