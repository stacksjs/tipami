import type { TsMap, vectorTileLayer } from 'ts-maps'
import { DARK, deliveryBasemapStyle, LIGHT } from './basemap-style'

/**
 * The basemap, powered by `ts-maps`'s delivery style and Tipami's self-hosted
 * z0-z14 vector tile server (`/api/tiles/{z}/{x}/{y}.pbf`).
 *
 * The server reads each tile once from MapsHQ (or OpenFreeMap, without a MapsHQ
 * key) and keeps it on disk, so browsers only ever talk to Tipami.
 */
export const TILES = '/api/tiles/{z}/{x}/{y}.pbf'
export const MAX_ZOOM = 14
export const MAP_STYLESHEET_HREF = '/assets/styles/ts-maps.css'

/**
 * Activate the fingerprinted map stylesheet on demand so routes whose map sits
 * below the fold or behind a view toggle (Place, Discover, Lists) never pay
 * 15 KB of render-blocking CSS on first paint while still serving the hashed
 * `.stx-<hash>.css` asset emitted by STX.
 */
export function ensureMapStyles(): void {
  if (typeof document === 'undefined' || !document.head)
    return
  const deferred = document.querySelector<HTMLLinkElement>('link[data-map-stylesheet]')
  if (deferred) {
    if (deferred.media !== 'all')
      deferred.media = 'all'
    return
  }
  if (document.querySelector(`link[href="${MAP_STYLESHEET_HREF}"]`))
    return
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = MAP_STYLESHEET_HREF
  document.head.append(link)
}

/**
 * Add the delivery basemap and keep it synchronized with both Tipami's manual
 * theme switcher (`data-theme`) and the OS color scheme (`prefers-color-scheme`)
 * via `ts-maps`'s built-in `map.bindTheme()`.
 */
export function basemap(vectorTileLayerFactory: typeof vectorTileLayer, map: TsMap, element: HTMLElement): void {
  ensureMapStyles()
  const light = deliveryBasemapStyle('light', TILES, MAX_ZOOM)
  const dark = deliveryBasemapStyle('dark', TILES, MAX_ZOOM)

  if (typeof map.bindTheme === 'function') {
    map.bindTheme({
      theme: 'auto',
      attribute: 'data-theme',
      styles: { light, dark },
      onThemeChange: (isDark) => {
        element.style.background = (isDark ? DARK : LIGHT).background
      },
    })
    return
  }

  element.style.background = LIGHT.background
  vectorTileLayerFactory({
    url: TILES,
    sourceMaxZoom: MAX_ZOOM,
    maxZoom: 19,
    renderer: 'canvas2d',
    layers: light,
  }).addTo(map)
}
