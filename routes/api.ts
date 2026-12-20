import { createCsrfCookie, csrfCookieToken } from '@stacksjs/defaults/app/Middleware/Csrf.ts'
import { route } from '@stacksjs/router'
import { storefrontOrigin } from '../app/Actions/Request/context'

/**
 * The root of Tipami's JSON API, mounted under `/api` and answered by the API
 * process: the CSRF cookie and the health checks.
 *
 * Everything else is split by domain into the route files app/Routes.ts lists
 * (routes/places.ts, orders.ts, payments.ts, ...), each mounted under `/api`
 * too. Their handlers are named functions in app/Actions, and they call the
 * same functions the server-rendered pages do, so a client and a page cannot
 * drift apart on what counts as open, near, or orderable.
 */

/** `GET /api/csrf` - set the double-submit CSRF cookie a native or web client sends back. */
route.get('/csrf', async (request: Request) => {
  const token = csrfCookieToken(request)
  const cookie = createCsrfCookie(request, /^[a-f0-9]{64}$/.test(token) ? token : undefined)
  // The public storefront can terminate TLS at the gateway before reaching this listener.
  const secure = storefrontOrigin().startsWith('https://') && !cookie.endsWith('; Secure')
  // Native HTTP sessions may already have this cookie without exposing their cookie jar to JavaScript.
  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'private, no-store',
      'Set-Cookie': secure ? `${cookie}; Secure` : cookie,
    },
  })
})

route.health()
