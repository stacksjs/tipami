# Deployment, Docs Auth, and Environment

Tipami deploys automatically from `main` after CI passes (`.github/workflows/ci.yml` -> `.github/workflows/deploy.yml`) onto a shared Hetzner server managed by Stacks (`config/cloud.ts`).

## Production Topology

`config/cloud.ts` declares five sites and processes attached to the `stacks` Hetzner host behind the `rpx` reverse proxy with on-demand TLS:

| Site / Process | Public host | Bind / Port | Role |
| --- | --- | --- | --- |
| `docs` | `tipami.org/docs` (HTTP Basic auth protected) | Static (`dist/docs/.bunpress`) | BunPress documentation site, built during deploy and gated at `rpx` via `DOCS_AUTH_USER` / `DOCS_AUTH_PASSWORD` |
| `main` | `tipami.org` (`www.tipami.org` and legacy `smakelo.stacksjs.com` redirect here) | `127.0.0.1:3210` | Per-request STX views server, scheduler (`RollCsaBoxes`, `AnnounceKitchenOrders`, `EscalateUnacknowledgedOrders`, `ReconcileCourierTransfers`, `PublishRecurringSurplusBags`, `SyncSearchHqIndex`, `RunMarketplaceHousekeeping`, `MaintainSqliteDatabase`, `PruneOldRecords`, `ClearOldPersonalData`), and database queue workers (`delivery-offers`, `delivery-refunds`, `dine-refunds`, `order-activity`, `merchant-transfers`, `emails`) |
| `api` | Loopback only (proxied via `/api` from `main`) | `127.0.0.1:3218` | Tipami JSON API with `STACKS_DEFAULT_ROUTES=auth,social` |
| `dashboard` | `smakelo-ops.stacksjs.com` | `127.0.0.1:3220` | Hosted Stacks Admin Dashboard with the Marketplace operations module |
| `dashboard-api` | Loopback only | `127.0.0.1:3228` | Dashboard API with `STACKS_DEFAULT_ROUTES=auth,dashboard` sharing Tipami's live SQLite database |

## Password-Protected Documentation and Automated Captures

Tipami's documentation site is served at `https://tipami.org/docs/` behind `rpx` HTTP Basic authentication (equivalent to nginx `htpasswd`):

- **Credentials live only in secrets:** `DOCS_AUTH_USER` and `DOCS_AUTH_PASSWORD` are stored in the GitHub `production` environment secrets (never committed in the repository) and passed only to the deploy step so `config/cloud.ts` wires them into the `rpx` `/docs` route.
- **Deploy-time enforcement:** `.github/workflows/deploy.yml` refuses to deploy if `DOCS_AUTH_USER` or `DOCS_AUTH_PASSWORD` is missing, and verifies post-deploy that `GET https://tipami.org/docs/` returns `401` unauthenticated and `200` with valid credentials.
- **Crawler protection:** `config/docs.ts` emits `robots.txt` with `Disallow: /` and `<meta name="robots" content="noindex, nofollow">` on every docs page.
- **Automated screenshots and user stories:** `.github/workflows/docs-media.yml` runs `./buddy docs:screenshots` (`config/screenshots.ts`) and `./buddy docs:stories` (`config/stories.ts`) every night and on demand. It publishes `docs/screens.md`, `docs/public/screens/`, `docs/stories/` and `docs/public/stories/` as the `docs-media` release asset. Git ignores those paths. CI and the deploy fetch them with `bun run docs:media` before they build the docs, so a new capture reaches the site with the next deploy of `main`.
- **Docs-only releases:** After main CI passes, the deploy reads the active release on each site. When a commit changes only `docs/` and all four application sites already serve the tested application content, Buddy publishes the documentation site by itself. If a previous application change is still pending or a release cannot be verified, the tested revision goes through the full deploy. Use the maintainer's **Deploy** workflow for an environment or secret change.

### Persistent SQLite Database and Uploads

All four processes share `/var/lib/smakelo/smakelo.sqlite`, and `STORAGE_ROOT` points local file storage at `/var/lib/smakelo/uploads` beside it, both outside the release directory so deployments never discard live orders, claims, favorites, table QR codes, or uploaded delivery and guide photos.

On release startup (`preStart`), `main` runs:

1. `bun install --frozen-lockfile`
2. Creates the database, uploads and backup directories if they are missing
3. `buddy db:backup --before-migrations`, which stops the release rather than migrate a database it could not copy (see [Backups and restore](/reference/backups))
4. `buddy migrate --no-generate`
5. `buddy seed:demo --if-empty` (seeds only an uninitialized database; existing databases are preserved intact)

## Post-Deploy Verification

`.github/workflows/deploy.yml` verifies the live deployment before reporting success. Checks the site cannot trade without run first: the live build, Stripe checkout, the three webhooks and the dashboard. If one of them fails, or the deploy itself does, the workflow puts the previous release back. The rest run after that and fail the workflow without a rollback.

- For a full production release, polls `https://tipami.org/` until `<meta name="stx-build">` changes to the new release build ID.
- For a docs-only release, probes checkout during deployment and checks that the tested docs revision is live while all four application release IDs and the storefront and dashboard build IDs stay the same.
- Confirms `resources/assets/styles/ts-maps.css` matches `/assets/styles/ts-maps.css` byte for byte.
- Verifies configured Google and Apple social sign-in providers and redirect URLs.
- When Stripe sandbox secrets are present, verifies `/api/payment/notice`, `/api/payment/order-webhook`, `/api/csa/cardoon-farm/plans`, `/api/csa/billing/webhook`, and `/api/dine/billing/webhook` enforce signed webhooks.
- Verifies `https://smakelo-ops.stacksjs.com/marketplace` redirects unauthenticated requests to `/login`, serves dashboard CSS assets, and returns `401` on unauthenticated admin API requests.

Between releases, `.github/workflows/uptime.yml` checks every 20 minutes that `/discover` renders and that every service in `/api/health` is up. GitHub emails the person who last changed its schedule when a check fails.

## Environment Variables and Secrets

### Core Application and Database

| Variable | Required | Description |
| --- | --- | --- |
| `APP_NAME` | Yes | Application display name (`Tipami`) |
| `APP_ENV` | Yes | `local`, `development`, `staging`, `production`, or `test` |
| `APP_KEY` | Yes | Signs session tokens and delivery-address confirmation tokens. Never rotate unintentionally in production. |
| `APP_DOMAIN` | Production | Public domain (defaults to `tipami.org`) |
| `APP_URL` | Yes | Public origin (`https://tipami.org`) used in QR codes, OAuth callbacks, and Craft mobile builds |
| `DB_CONNECTION` | Yes | `sqlite` |
| `DB_DATABASE`, `DB_DATABASE_PATH` | Production | Path to persistent SQLite file (`/var/lib/smakelo/smakelo.sqlite`) |
| `STORAGE_ROOT` | Production | Persistent uploads directory outside the release directory (`/var/lib/smakelo/uploads`; local dev defaults to `storage/app`) |
| `QUEUE_DRIVER` | Production | `database` |
| `SQLITE_BACKUP_DIR` | Production | Directory for the nightly `VACUUM INTO` snapshot (`/var/lib/smakelo/backups`). Unset, no backup is taken. |
| `DB_BACKUP_DESTINATION` | Recommended | Bucket for encrypted copies of the database and uploads (`s3://bucket/prefix`). Unset, every backup is on the server's own disk. See [Backups and restore](/reference/backups). |
| `TIPAMI_PERSONAL_DATA_RETENTION_DAYS` | Optional | Clears names, phone numbers, emails, delivery addresses, map pins, notes and messages of finished bookings, claims, inquiries and orders after this many days, for good. At least 30. Once set, the privacy page names the period. Unset, they are kept |
| `DB_BACKUP_KEY` | With a destination | Encrypts the copies that leave the server, and is needed to open them. Make one with `./buddy db:backup-key`. |
| `SUPPORT_EMAIL` | Optional | Customer support mailbox linked from tracking and the policies (defaults to `support@tipami.org`) |
| `DASHBOARD_DOMAIN` | Optional | Host of the operations dashboard (defaults to `smakelo-ops.stacksjs.com`) |
| `COURIER_PING_RETENTION_DAYS` | Optional | Days a courier's GPS fixes are kept, 1 to 365 (default 30) |
| `TILE_CACHE_ROOT` | Optional | Cache directory for vector tiles fetched on demand (defaults to `<STORAGE_ROOT>/tiles`) |
| `TIPAMI_SURPLUS_MAX_HOLDS` and the other `TIPAMI_FEATURE_*`, `TIPAMI_LOYALTY_*`, `TIPAMI_SURPLUS_*`, `TIPAMI_SEAL_*`, `TIPAMI_REFERRAL_*`, `TIPAMI_COOP_PASS_*` | Optional | Marketplace switches and limits read by `config/marketplace.ts`, each listed with its default in `.env.example` (for example, at most 2 rescue bags held per buyer) |

### Stripe Sandbox and Connect

| Variable | Required | Description |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | Optional | Stripe test secret key (`sk_test_...`). Live keys are rejected. |
| `STRIPE_PUBLISHABLE_KEY` | Optional | Stripe test publishable key (`pk_test_...`) from the same sandbox |
| `TIPAMI_STRIPE_MODE` | Optional | `test` (default) or `live`. Every Stripe key, object and webhook event must belong to this mode: test mode refuses live keys, live mode refuses test keys, and webhook events from the other mode or about a connected account are acknowledged, logged and ignored. The demo always runs `test`. |
| `TIPAMI_STRIPE_CONNECT_ENABLED` | Optional | `true` to enable merchant Stripe Connect onboarding and destination charges |
| `TIPAMI_STRIPE_EUR_CHECKOUT_CONFIGURATION` | Optional | Stripe sandbox payment method configuration ID (`pmc_…`) for card and iDEAL on EUR destination charges. Requires Connect. |
| `TIPAMI_STRIPE_EUR_SEPA_CHECKOUT_CONFIGURATION` | Optional | Separate sandbox configuration ID (`pmc_…`) with card, iDEAL and SEPA Direct Debit for advance EUR orders. Requires Connect and the order webhook. Leave unset to keep the standard booking window. |
| `TIPAMI_STRIPE_EUR_WERO_CHECKOUT_CONFIGURATION` | Optional | Dedicated Stripe sandbox [Connect parent configuration](https://docs.stripe.com/connect/multiple-payment-method-configurations) ID (`pmc_…`) for standalone Wero. Requires Connect, the signed order webhook and a configuration distinct from regular EUR and advance SEPA. Only opted-in eligible German partners use it. |
| `STRIPE_ORDER_WEBHOOK_SECRET` | Required for hosted checkout | Sandbox platform signing secret (`whsec_...`) for `POST /api/payment/order-webhook`. Subscribe to `payment_intent.processing`, `payment_intent.payment_failed`, `payment_intent.succeeded`, `payment_intent.canceled`, `charge.updated`, `refund.created`, `refund.updated`, `refund.failed`, `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`, `charge.dispute.funds_withdrawn` and `charge.dispute.funds_reinstated`. On an older Stripe API version, `charge.refund.updated` takes the place of `refund.updated`. |
| `STRIPE_CSA_WEBHOOK_SECRET` | Optional | Signing secret (`whsec_...`) for `POST /api/csa/billing/webhook`, the subscription endpoint for farm shares and the Co-op Pass. Subscribe to `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid` and `invoice.payment_failed`. Without it the Co-op Pass is not sold. |
| `TIPAMI_ALLOW_DEMO_PASS` | Optional | `true` gives every signed-in buyer a free 30-day Co-op Pass instead of selling the subscription. Ignored unless `TIPAMI_STRIPE_MODE` is `test`. Defaults to `false`. |
| `STRIPE_DINE_WEBHOOK_SECRET` | Optional | Signing secret (`whsec_...`) for `POST /api/dine/billing/webhook`, which settles table bills. Subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `refund.created`, `refund.updated`, `refund.failed`, `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`, `charge.dispute.funds_withdrawn` and `charge.dispute.funds_reinstated`. |

### Private Loopback OSRM Routing

All four variables must be loopback HTTP/HTTPS origins (`http://127.0.0.1:<port>` or `http://[::1]:<port>`):

| Variable | Market and Profile | Installed service origin |
| --- | --- | --- |
| `TIPAMI_OSRM_LA_CAR_URL` | Los Angeles car and motor scooter routing | `http://127.0.0.1:15080` |
| `TIPAMI_OSRM_LA_BIKE_URL` | Los Angeles bicycle routing | `http://127.0.0.1:15081` |
| `TIPAMI_OSRM_NRW_CAR_URL` | Nordrhein-Westfalen car and motor scooter routing | `http://127.0.0.1:15082` |
| `TIPAMI_OSRM_NRW_BIKE_URL` | Nordrhein-Westfalen bicycle routing | `http://127.0.0.1:15083` |

[Install and refresh the private road graphs](/features/delivery-and-tracking#installing-and-refreshing-osrm-graphs)

### Optional Social Sign-In and Mobile Builds

| Variable | Purpose |
| --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Enables Google OAuth sign-in |
| `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` | Enables Sign in with Apple (`.p8` key contents) |
| `ANDROID_GOOGLE_SERVICES_FILE` | Path to Firebase `google-services.json` to enable Android push notifications |
| `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_PRIVATE_KEY` | An Apple Push Notifications key (`.p8` contents on one line, `\n` for line breaks), for order Live Activity updates |
| `APNS_TOPIC` | The iOS bundle ID (`org.tipami.app`, the default). The Live Activity topic suffix is added on send |
| `APNS_ENVIRONMENT` | `production` (default; TestFlight and App Store builds) or `sandbox` (builds run from Xcode) |
| `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` | Firebase Cloud Messaging service account, for push notifications to Android phones |
| `EXPO_ACCESS_TOKEN` | Expo push access token |
| `ANDROID_APP_LINK_CERT_SHA256` | SHA-256 of the Android signing certificate, comma-separated for several. `/.well-known/assetlinks.json` is served only when it is set |
| `TESTFLIGHT_TESTERS` | Comma-separated tester addresses `buddy release:ios` and `release:testers` add to a build. Set it where the release runs, never in git |
| `IOS_OUTPUT`, `ANDROID_OUTPUT` | Custom output directories for `./buddy build:ios` and `./buddy build:android` |

### Order Live Activity updates

In the iPhone app an order on its way is a Live Activity on the lock screen and in the Dynamic Island. The app updates it while it is open. For the rest of the time it leaves the activity's push token with the server (`POST /api/orders/track/{code}/activity`, table `order_activity_tokens`), sent again whenever Apple replaces it.

The server builds what the activity is told from the same reading the tracking page shows (`app/Actions/Order/activity-push.ts`): the headline, arrival window and progress, in the language the buyer was reading. A token is dropped when its order ends or when Apple reports the activity gone.

Two states are more than a line of status:

- **Around the corner.** The headline is "Almost here!", the detail reads "On-time" (green) or "Running late" (orange) before "Arriving now", and the two buttons become "Call" and "Message". A widget can do neither, so they are links into the tracking page (`&call=1`, `&message=1`), which dials the courier or opens the thread.
- **Delivered.** The activity ends on "Order delivered at 12:27 PM" and, where the place takes reviews, "Tap to rate" over a row of stars. It stays for half an hour counted from the delivery, then clears. Its tap opens the tracking page, which sends a delivered, unrated order on to `/rate`. A cancelled order stays fifteen minutes.

Every change to an order queues the job `PushOrderActivity` on the `order-activity` queue (`queueActivityPush` in `app/Actions/Order/tracking-stream.ts`), at most one per two seconds per order, and only for an order some phone follows. The job sends nothing to a phone that already shows the state. A new stage goes at Apple's high priority; a state that only counted its minutes down goes at the free one.

Delivery through Apple uses the five `APNS_*` values above. Production reads them from the GitHub `production` environment, like every other setting the deploy writes to the server: the key id and the private key as secrets, the team, topic and environment as variables.

```bash
gh secret set APNS_KEY_ID --env production --body '<key id>'
gh secret set APNS_PRIVATE_KEY --env production < AuthKey_XXXXXXXXXX.p8
gh variable set APNS_TEAM_ID --env production --body '<team id>'
```

Without them no connection is opened and nothing fails: the activity marks itself stale at the end of its arrival window and says to open Tipami. The stars, the accent and the lingering end need an app shell built with `craft-native` 0.0.555 or newer; an older shell shows the same states without them.

### Observability HQ Suite and Stacks Mail

| Variable | Purpose |
| --- | --- |
| `BUGHQ_KEY`, `BUGHQ_READ_KEY`, `BUGHQ_PROJECT_ID` | BugHQ error and crash reporting (`config/bughq.ts`) |
| `LOGHQ_KEY`, `LOGHQ_READ_KEY`, `LOGHQ_PROJECT_ID` | LogHQ structured server log shipping (`config/loghq.ts`) |
| `COMMSHQ_KEY`, `COMMSHQ_READ_KEY` | CommsHQ support and outbound messaging (`config/commshq.ts`) |
| `ANALYTICSHQ_READ_KEY`, `ANALYTICSHQ_SITE_ID` | AnalyticsHQ traffic and conversion reporting (`config/analyticshq.ts`) |
| `MAPSHQ_KEY`, `MAPSHQ_READ_KEY`, `MAPSHQ_PROJECT_ID` | MapsHQ address and town search ahead of Photon and Nominatim (`app/Actions/Business/geocoder.ts`) |
| `MAPSHQ_TILES_KEY` | MapsHQ map tiles (`app/Actions/Tiles/serve.ts`): a publishable key with the `tiles` scope, since MapsHQ refuses secret keys for tiles. Without it tiles come from OpenFreeMap |
| `STACKS_MAIL_API_KEY` (secret), `STACKS_MAIL_API_URL`, `STACKS_MAIL_TENANT` | Stacks Mail transactional delivery. The key is what turns mail on; the address defaults to `https://mail.stacksjs.com` and the tenant to `tipami` |
| `MAIL_USERNAME`, `MAIL_PASSWORD` (secrets), `MAIL_MAILER`, `MAIL_HOST`, `MAIL_PORT` | SMTP delivery, for a server without a Stacks Mail key (`MAIL_MAILER=smtp`) |
| `MAIL_FROM_ADDRESS`, `MAIL_FROM_NAME` | Who mail is from (`hello@tipami.org`, `Tipami`) |

With neither a key nor an SMTP login no mail is sent: no receipts, password resets or alarms. The deploy warns about it, and the operations dashboard lists it with every other setting the server lacks (`app/Actions/Admin/server-setup.ts`).

### GitHub Production Environment Infrastructure Secrets

GitHub environment secrets and variables on the `production` environment are the only store of production configuration. There is no encrypted `.env.production`: the Deploy workflow writes the secrets and variables it is given into the `.env` it passes to `buddy deploy --env-file .env`, and that file is what the server runs with.

Automated deploys refuse to start without `DEPLOY_SSH_KEY`, `APP_KEY`, `HCLOUD_TOKEN`, `PORKBUN_API_KEY`, `PORKBUN_SECRET_KEY`, `DOCS_AUTH_USER`, and `DOCS_AUTH_PASSWORD` (plus `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` for legacy domain DNS). `bash scripts/setup-deploy-secrets.sh` installs the SSH key, proves the server accepts it, and copies `APP_KEY`, `HCLOUD_TOKEN` and the Cloudflare pair from your local `.env`. The application settings the workflow passes through (Stripe, social sign-in, push, mail, the HQ suite, routing engines) are listed in the `Write the production env` step of `.github/workflows/deploy.yml`; set each one with `gh secret set <NAME> --env production` or, when it is not secret, `gh variable set <NAME> --env production`.

### Edge Caching

Cloudflare does not store `/api/` answers on its own. Add a Cache Rule for `/api/tiles/*` and `/api/og/*` that marks them eligible for cache and respects the origin's cache headers. Tipami already sends `public, max-age=604800, stale-while-revalidate=2592000` for map tiles and `public, max-age=600, stale-while-revalidate=3600` for share cards, and neither sets a cookie. Leave every other `/api/` path uncached: those answers can belong to one person. After the rule is live, a second request for the same tile returns `cf-cache-status: HIT`.

### Browser Offline Assets

On `tipami.org`, the Cloudflare Cache Rule **Tipami offline resources bypass edge and browser caching** bypasses the edge cache for exactly `/sw.js` and `/offline/browser.html`. The Response Header Transform Rule **Do not store Tipami browser offline updates in the HTTP cache** sets `Cache-Control: no-store` on the same paths. The service worker installs the fallback in Cache Storage for offline use. The production deploy checks the public headers and matches both files against the release.
