import { route } from '@stacksjs/router'
import { postCspReport } from '../app/Actions/Request/csp-report'
import { getCsrf } from '../app/Actions/Request/csrf'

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
route.get('/csrf', getCsrf)

/** `POST /api/csp-report` - browsers report what the page policy would block. They send no CSRF pair. */
route.post('/csp-report', postCspReport).rateLimit(30, 'minute').skipCsrf()

route.health()
