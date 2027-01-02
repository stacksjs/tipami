# CLI Commands and Background Jobs

Tipami extends the Stacks `./buddy` CLI with custom application commands (`app/Commands/`), background jobs (`app/Jobs/`), and ten scheduled tasks (`app/Scheduler.ts`).

## Custom Buddy Commands

| Command | Options | Purpose |
| --- | --- | --- |
| `./buddy seed:demo` | `--fresh`, `--if-empty` | Seed markets, OpenStreetMap listings, fictional partners, menus, reviews, tables, CSA plans, demo accounts, and 600 demo orders |
| `./buddy import:places` | `--region <slug>`, `--limit <count>`, `--output <file>` | Fetch real restaurants, cafes, bakeries, groceries, and farms from Overpass into `database/data/osm-listings*.ts` or a reviewable JSON file |
| `./buddy import:places:review <file>` | `--only <ids>`, `--apply <revision>` | Preview and apply reviewed directory updates against the live database without overwriting curated/partner rows |
| `./buddy build:images` | - | Download and encode listing/dish photographs into local AVIF/WebP sets (`400px`, `800px`, `1600px`) with SplatHash placeholders |
| `./buddy build:splathash` | - | Bundle `ts-images/splathash` into `public/js/splathash.js` for browser-side placeholder decoding |
| `./buddy build:tiles` | `--max-zoom` | Fetch the map tiles (zoom 0 to 13) of every region and listing into the tile cache, ahead of the first visitor |
| `./buddy lang:check` | `--strict` | Verify every key in `locales/en.yml` exists in `locales/de.yml` and `locales/nl.yml` (and reject extra keys with `--strict`) |
| `./buddy search:sync` | - | Index live businesses and active partner dishes into SearchHQ (`tipami_places` and `tipami_dishes`) |
| `./buddy simulate:delivery` | `--order <id>`, `--steps <count>`, `--interval <ms>` | Dispatch a delivery order and stream simulated GPS pings along the pickup and dropoff legs through the real tracking pipeline |

## Useful Package Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `bun run dev` | `./buddy dev` | Start storefront views server and `/api` server |
| `bun run build:mobile-assets` | `bun scripts/build-mobile-assets.ts` | Regenerate `public/offline/index.html`, `public/offline/browser.html`, `public/images/logos/tipami-app.png` and `public/apple-touch-icon.png` |
| `bun run sync:map-css` | `bun scripts/sync-map-css.ts` | Sync `ts-maps` CSS stylesheet into `resources/assets/styles/ts-maps.css` |
| `bun run lint` / `lint:fix` | `./buddy lint` / `./buddy lint:fix` | Run Pickier linter |
| `bun run typecheck` | `tsc --noEmit -p tsconfig.json` | Typecheck application code with TypeScript 7 |
| `bun run test` | `./buddy test` | Run unit and feature tests |
| `bun run docs:media` | `bun scripts/docs-media.ts fetch` | Fetch the published screenshots and user stories |
| `bun run docs:links:check` | `./buddy docs:links --check` | Verify all internal documentation links resolve |

## Background Jobs and Queues

Tipami runs six dedicated database-backed queues in production (`config/cloud.ts` -> `QUEUE_DRIVER=database`):

| Job | Queue | Trigger and responsibility |
| --- | --- | --- |
| `ExpireDeliveryOffer` | `delivery-offers` | Scheduled with a 60-second delay when a courier receives a delivery offer; expires unanswered offers and dispatches to the next nearest courier |
| `ReconcileDeliveryCancellation` | `delivery-refunds` | Cancels or refunds Stripe payments and reconciles ledger entries when an order is cancelled |
| `DispatchPredictiveDelivery` | `delivery-offers` | Looks for a courier ahead of time, so one arrives as the food is ready |
| `SendCourierOfferPush` | `delivery-offers` | Sends the push alert for a new delivery offer |
| `ExpireWalletCheckout` | `delivery-refunds` | Releases an unpaid checkout's time slot, promo usage, wallet credit and stamps. Rechecks processing payments |
| `ReconcileOrderIssueRefund` | `delivery-refunds` | Settles the refund of an approved order problem |
| `RewardDeliveredOrder` | `delivery-refunds` | Adds punch-card stamps and referral rewards for a delivered order |
| `ReconcileWalletTransfer` | `merchant-transfers` | Pays a linked merchant for the part of an order paid with wallet credit |
| `SendKitchenOrderPush` | `order-activity` | Rings a kitchen's devices for one new order, retrying a failed send |
| `SendKitchenEscalation` | `order-activity` | Pages a kitchen about an order it has not acknowledged; emails the restaurant's owner once when no device was reached. Retries a send that can still succeed, and fails for good when there is nobody to tell |
| `PushOrderActivity` | `order-activity` | Updates the Live Activity on the buyer's lock screen |
| `SendPasswordResetEmailJob` | `emails` | Sends the password reset link in the language it was asked for in, to an address that has an account |
| `ReconcileDineShareRefund` | `dine-refunds` | Processes and verifies Stripe refunds for paid dine-in table check shares |
| `RollCsaBoxes` | Default (scheduled) | Runs hourly in UTC via `app/Scheduler.ts`; reconciles Stripe CSA billing, resumes paused shares, and schedules boxes at `05:00` local market time |
| `AnnounceKitchenOrders` | Default (scheduled) | Runs every 15 seconds in UTC; queues one `SendKitchenOrderPush` for each order that has become the kitchen's to make: paid, or nothing to pay, and not scheduled for later |
| `EscalateUnacknowledgedOrders` | Default (scheduled) | Runs every 2 minutes in UTC; alerts kitchens when a ready-now paid order waits more than 4 minutes unacknowledged (skips future scheduled and unpaid orders) |
| `ReconcileCourierTransfers` | Default (scheduled) | Runs every minute in UTC; reconciles pending courier Stripe transfers |
| `PublishRecurringSurplusBags` | Default (scheduled) | Runs every 30 minutes in UTC; republishes recurring Rescue Bags, notifies savers, and expires past-window bags |
| `SyncSearchHqIndex` | Default (scheduled) | Runs every 30 minutes in UTC; syncs live businesses and active partner dishes into SearchHQ when connected |
| `RunMarketplaceHousekeeping` | Default (scheduled) | Runs every 5 minutes in UTC; marks stale waitlist notifications as `no_show`, cancels abandoned 24h+ group orders, expires uncollected surplus holds, and lapses expired passes |
| `MaintainSqliteDatabase` | Default (scheduled) | Runs at 03:30 UTC; backs up the database, then optimizes it and checkpoints the write-ahead log |
| `PruneOldRecords` | Default (scheduled) | Runs at 04:15 UTC; removes error records, order idempotency keys and settled checkout attempts older than 90 days |
| `ClearOldPersonalData` | Default (scheduled) | Runs at 04:30 UTC; clears personal details past `TIPAMI_PERSONAL_DATA_RETENTION_DAYS`, and does nothing while that is unset |

## Automated User Stories

`config/stories.ts` defines ten end-to-end browser journeys covering every persona in Tipami (guest, customer, single restaurant, two restaurants under one account, German restaurant, US farm, German farm, US courier on a phone viewport, German courier on a phone viewport, and operations).

```bash
# Record every story (requires `./buddy dev` running against seeded demo data)
./buddy docs:stories

# Verify committed recordings match config/stories.ts and watched source files
./buddy docs:stories --check
```

A console error, failed HTTP request, or unreachable link fails the story run. See the published recordings under [User Stories](/stories/).
