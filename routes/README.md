# Routes

The pages are stx views under `resources/views/`, which the views server
resolves by file, so they need no route. These files hold the HTTP endpoints
the views server cannot answer itself. `app/Routes.ts` decides which files load:
only `api` and `web`.

| File | Mounted at | What it holds |
|---|---|---|
| `api.ts` | `/api` | The JSON API the site, the merchant portal and the native apps call: places and menus, checkout and payments, orders and tracking, couriers, farm shares, group orders, dine-in tabs, accounts, the merchant portal (`/manage`) and the operations console (`/admin`). Each route names an action under `app/Actions/`. |
| `platform-extensions.ts` | `/api` | Merchant, courier, admin and community endpoints (reviews, lists, questions, profiles, tasters), registered by `api.ts` through `registerPlatformExtensionRoutes()` and kept in their own file for size. |
| `web.ts` | `/` | The few routes the site root needs, such as `/.well-known/assetlinks.json`. Each is also listed in `config/server.ts` `proxy.paths`, because the views server forwards only those paths to the API process. |

A new file here loads only once it is added to `app/Routes.ts`.
