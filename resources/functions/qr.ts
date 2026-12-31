import { tipamiQrDataUri } from '../../app/Shared/tipami-qr'

/**
 * Generates an inline SVG data URI for any pickup code or share URL so web
 * screens can render scannable, Tipami-branded QR codes without raw HTML injection.
 */
export function qrDataUri(value: string): string {
  const clean = String(value ?? '').trim()
  if (!clean)
    return ''
  try {
    return tipamiQrDataUri(clean, {
      margin: 2,
      size: 168,
    })
  }
  catch {
    return ''
  }
}
