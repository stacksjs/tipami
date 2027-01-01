import type { SvgOptions } from 'ts-qr-codes'
import { toSvg, toSvgDataUri } from 'ts-qr-codes'

/**
 * Tipami squircle brand mark embedded in the center of every QR code.
 * Matches `public/images/logos/tipami.svg` so table tents, receipt review
 * codes, share sheets, and app-download QR codes carry one recognizable mark.
 */
export const TIPAMI_QR_LOGO_SVG = '<rect width="48" height="48" rx="13" fill="#fa5f2c"/><path fill="#fff" fill-rule="evenodd" d="M24 41.8C24 41.8 11.2 31.4 11.2 19.4a12.8 12.8 0 0 1 25.6 0C36.8 31.4 24 41.8 24 41.8ZM22.95 28.4V23C19 22.5 16.7 19.9 16.7 15.6C20.5 15.6 23.2 17.3 24 20.6C24.8 17 27.5 14.8 31.3 14.8C31.3 19.4 28.9 22.1 25.05 22.7V28.4a1.05 1.05 0 0 1-2.1 0Z"/>'

export interface TipamiQrOptions {
  size?: number
  margin?: number
  title?: string
}

/**
 * Shared branded QR options for `ts-qr-codes`.
 *
 * Uses crisp square data modules (100% cell fill so small phone-sized QR codes
 * scan reliably under `jsqr` and camera decoders), rounded finder eyes, warm
 * obsidian ink on pure white, and the Tipami squircle mark in the center (which
 * automatically enables Level H 30% error correction and clears modules under
 * the logo).
 */
export function tipamiQrOptions(options: TipamiQrOptions = {}): SvgOptions {
  return {
    size: options.size ?? 168,
    margin: options.margin ?? 2,
    title: options.title,
    color: '#1b1a18',
    background: '#ffffff',
    moduleStyle: 'square',
    finderStyle: 'rounded',
    logo: {
      content: TIPAMI_QR_LOGO_SVG,
      viewBox: '0 0 48 48',
      size: 0.22,
      background: '#ffffff',
      radius: 1.2,
      padding: 0.5,
    },
  }
}

/** Renders a branded, rounded Tipami QR code as inline SVG markup. */
export function tipamiQrSvg(value: string, options: TipamiQrOptions = {}): string {
  const clean = String(value ?? '').trim()
  if (!clean)
    return ''
  return toSvg(clean, tipamiQrOptions(options))
}

/** Renders a branded, rounded Tipami QR code as an `image/svg+xml` data URI. */
export function tipamiQrDataUri(value: string, options: TipamiQrOptions = {}): string {
  const clean = String(value ?? '').trim()
  if (!clean)
    return ''
  return toSvgDataUri(clean, tipamiQrOptions(options))
}
