import { divIcon, Marker, pinIcon, TsMap, vectorTileLayer } from 'ts-maps'
import { basemap } from '../functions/map'

/*
 * Every map on a place page, in one module the page imports with `import()`:
 * the map library is as big as the rest of the page, and most readers never
 * scroll to the map or reach checkout.
 */
export { setupPinMap } from './pin-map'

/**
 * The map.
 *
 * The map library owns its DOM. The route supplies the public coordinates.
 */
export function placeMap(element: HTMLElement | null, point: any): (() => void) | null {
  if (!element || !Number.isFinite(point?.lat) || !Number.isFinite(point?.lng))
    return null

  /*
   * Set up like the discover map, because it is the same map.
   *
   * It had the library's defaults - a blue teardrop and its own zoom buttons -
   * next to a page using ours everywhere else, and the tiles at full
   * saturation next to the photographs. One pin, one place, no controls: this
   * map answers "where is it", and a reader who wants to move around it has
   * the whole of /discover for that.
   */
  /*
   * A home kitchen is shown as an area rather than a point, and further out.
   *
   * Its coordinates arrive rounded to about a kilometre (see `mapCoordinates`
   * in place-view.ts), so zoom 15 would render that rounding as a confident
   * pin on one particular house - the wrong house, and stated far more
   * precisely than it is known. Zoom 13 puts the whole rounded square on
   * screen, which is the honest reading of the number.
   */
  const map = new TsMap(element, {
    center: [point.lat, point.lng],
    zoom: point.approximate ? 13 : 15,
    zoomControl: false,
    attributionControl: false,
    fadeAnimation: false,
  })

  basemap(vectorTileLayer, map, element)

  /*
   * A pin rather than the dot the results map uses.
   *
   * There, a dot is right: sixty of them, and the shape only has to say which
   * ones take orders. Here there is one marker and it is the answer to the
   * only question the map is asked, so it gets a shape with a point.
   *
   * Anchored at the tip, not the middle. A pin centred on its coordinate is
   * pointing at a spot half its own height further up the street.
   */
  new Marker([point.lat, point.lng], {
    icon: point.approximate
      /*
       * A soft disc, centred on its coordinate rather than anchored at a tip.
       * A pin points; this is the shape for "somewhere in here", and it is
       * roughly the size of the area the rounding leaves at zoom 13.
       */
      ? divIcon({
          className: 'pin-wrap',
          html: '<span class="pin-area"></span>',
          iconSize: [96, 96],
          iconAnchor: [48, 48],
        })
      : pinIcon({ variant: 'pin' }),
  }).addTo(map)

  return () => {
    try {
      map.remove()
    }
    catch {}
  }
}
