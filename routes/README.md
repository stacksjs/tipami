# Routes

The pages are stx views under `resources/views/`, which the views server
resolves by file, so they need no route. These files hold the HTTP endpoints
the views server cannot answer itself. `app/Routes.ts` decides which files load.

| File | Mounted at | What it holds |
|---|---|---|
| `api.ts` | `/api` | The CSRF cookie and the health checks. |
| `places.ts` | `/api` | Search, place pages and menus, regions and locations, map tiles, media, rescue bags, the public marketplace settings. |
| `orders.ts` | `/api` | Placing, quoting and tracking orders, order changes, photos, messages, issues, reorders, ratings, group orders. |
| `payments.ts` | `/api` | Card and wallet payments, the native payment hand-off, the order payment webhook, ledger statements and payouts. |
| `dine.ts` | `/api` | Table sessions, tabs and their bills, the dine payment webhook, the waitlist, table reservations. |
| `courier.ts` | `/api` | The courier console, stops, offers, location pings, offer alerts, Stripe Connect onboarding, invitations. |
| `merchant.ts` | `/api` | The kitchen board and kitchen tools, listing claims, partner inquiries, the merchant portal (`/manage`). |
| `social.ts` | `/api` | Reviews, tasters and lists, activity, profiles, questions, check-ins, share cards. |
| `account.ts` | `/api` | The signed-in account, saved addresses and places, push devices, loyalty, the co-op pass, referrals. |
| `farm-shares.ts` | `/api` | Farm share plans, memberships and their billing. |
| `admin.ts` | `/api` | The operations console (`/admin`) and the claim queue. |
| `web.ts` | `/` | The few routes the site root needs, such as `/.well-known/assetlinks.json`. Each is also listed in `config/server.ts` `proxy.paths`, because the views server forwards only those paths to the API process. |

A route file is a list of registrations: path, handler, and the rate limit,
CSRF exemption or middleware that goes with it. A handler longer than a few
lines is a named function in `app/Actions/<Domain>/endpoints.ts` (the admin,
merchant and order domains have a second `*-endpoints.ts` for a sub-area). The
request helpers every handler shares (who is asking, refusals, reading a body)
are in `app/Actions/Request/`. Route tests load every `/api` file through
`tests/support/api-routes.ts`, which reads app/Routes.ts.

A new file here loads only once it is added to `app/Routes.ts`.
