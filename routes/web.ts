import { route } from '@stacksjs/router'
import { androidAssetLinks } from '../app/Actions/Mobile/asset-links'

/**
 * Routes at the site root (app/Routes.ts loads this file with no prefix).
 *
 * The views server forwards only the paths listed in config/server.ts
 * `proxy.paths` to the API process, so each route here is listed there too.
 */

/** Android App Links verification (app/Actions/Mobile/asset-links.ts). */
route.get('/.well-known/assetlinks.json', () => {
  const statements = androidAssetLinks()
  if (!statements)
    return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  return new Response(JSON.stringify(statements), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
  })
})
