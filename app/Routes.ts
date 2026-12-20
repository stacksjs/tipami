/**
 * Route Registry
 *
 * `routes/api.ts` is auto-prefixed with `/api` and answered by the API
 * process. The rest of the API is split by domain into one file each, mounted
 * under `/api` the same way (`prefix: 'api'`); see routes/README.md. Path
 * matching prefers literal segments to placeholders whatever the order, so
 * the order here is only the order they load in. The pages themselves are stx views under `resources/views/`, which
 * the views server resolves by file, so most of this app needs no routes at
 * all. `routes/web.ts` holds the few the site root needs (well-known files);
 * each is also listed in config/server.ts `proxy.paths`.
 *
 * @see https://docs.stacksjs.org/routing
 */

import type { RouteRegistry } from '../storage/framework/defaults/app/Routes'

export type { RouteDefinition, RouteRegistry } from '../storage/framework/defaults/app/Routes'

export default {
  api: 'api',
  'places': { path: 'places', prefix: 'api' },
  'orders': { path: 'orders', prefix: 'api' },
  'payments': { path: 'payments', prefix: 'api' },
  'dine': { path: 'dine', prefix: 'api' },
  'courier': { path: 'courier', prefix: 'api' },
  'merchant': { path: 'merchant', prefix: 'api' },
  'social': { path: 'social', prefix: 'api' },
  'account': { path: 'account', prefix: 'api' },
  'farm-shares': { path: 'farm-shares', prefix: 'api' },
  'admin': { path: 'admin', prefix: 'api' },
  web: 'web',
} satisfies RouteRegistry
