# HTTP API Reference

Tipami mounts its JSON API under `/api` (`routes/api.ts` and the per-domain route files `app/Routes.ts` lists, see `routes/README.md`). Every endpoint calls the same action modules as the STX views so web pages, native Craft mobile/desktop apps, and external clients share identical behavior.

## Conventions

- **Authentication:** Send `Authorization: Bearer <token>` for account, merchant, courier, and operator endpoints. Missing credentials return `401`; insufficient role or team ownership returns `403`.
- **Guest identity:** Send `x-visitor: <token>` for anonymous browsing state (cart/checkout, saved places, guest addresses, guest orders, reviews, and CSA shares).
- **Caching:** Private, payment, tracking, and operator endpoints return `Cache-Control: private, no-store`.
- **Response envelope:** Successful responses return `{ "data": ... }`; errors return `{ "message": "...", "code": "..." }` with standard HTTP status codes (`401`, `403`, `404`, `409`, `422`, `502`, `503`).

## Discovery, Menus, and Reviews

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/businesses` | Public | Search places (`lat`, `lng`, `radius`, `q`, `type`, `open_now`, `partners_only`, `sort`, `limit`) |
| `GET /api/businesses/{slug}` | Public | Place details, hours, summary menu, reviews (`308` redirect if merged) |
| `GET /api/businesses/{slug}/menu` | Public | Full menu with modifier groups; accepts `?scheduledFor=<ISO-UTC>` |
| `GET /api/businesses/{slug}/order-times` | Public | Live 15-minute scheduling slots up to 7 days in market time |
| `GET /api/businesses/{slug}/reviews` | Public / Visitor | Reviews, rating stats, and `canReview` flag |
| `POST /api/businesses/{slug}/reviews` | Visitor / User | Submit a partner business review (1-5 stars, >= 20 chars) |
| `POST /api/reviews/{id}/helpful` | Visitor / User | Toggle a helpful vote on a review |
| `POST /api/reviews/{id}/respond` | Merchant | Publish an owner reply to a review |
| `GET /api/saved` | Visitor / User | List saved places |
| `POST /api/businesses/{slug}/save` | Visitor / User | Save or unsave a place |
| `POST /api/businesses/{slug}/claim` | Public | File a business ownership, correction, or removal claim |
| `POST /api/subscribe` | Public | Subscribe an email address (constant response for new vs. existing) |
| `GET /api/search/typeahead` | Public | Header search: places, dishes, public lists and tasters for one query |
| `GET /api/discover/dine-out` | Public | Most-booked places for eating out (`cuisine`, `sort`, `limit`) |
| `GET /api/discover/search-hub` | Visitor / User | What the search screen shows before anything is typed |
| `GET /api/businesses/{slug}/promos` | Public | Promo codes a place is running |
| `GET /api/businesses/{slug}/lists` | Public | Public lists the place is on |
| `GET /api/csa/plans` | Public | Farm-share plans on sale (`market`, `limit`) |
| `GET /api/surplus`, `GET /api/businesses/{slug}/surplus` | Public | Rescue bags on offer, everywhere or at one place |
| `POST /api/surplus/{id}/reserve` | Visitor / User | Reserve a rescue bag |
| `POST /api/reviews/{id}/photos` | Visitor / User | Add photos to your own review |
| `POST /api/reviews/{id}/flag` | Visitor / User | Report a review (20/hour) |
| `POST /api/menu-photos/submit` | Visitor / User | Send in a photo of a dish (20/hour) |
| `GET /api/carts/hydrate` | Public | Current names and photos for the places in a basket (`slugs`) |
| `GET /api/regions`, `GET /api/locations/search`, `GET /api/locations/detect`, `POST /api/locations/select` | Public | Regions, place-name search, and finding and choosing a location |
| `GET /api/config/marketplace` | Public | Which marketplace features are on |
| `GET /api/media/{kind}/{uuid}`, `GET /api/tiles/{z}/{x}/{y}` | Public | Uploaded photos and vector map tiles |

## Community

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET/POST /api/profile` | Bearer | Read or save your public profile |
| `GET /api/people/{handle}` | Optional Bearer | A person's public profile |
| `POST /api/people/{handle}/follow`, `DELETE /api/people/{handle}/follow` | Bearer | Follow or unfollow a person by handle |
| `POST /api/tasters/{id}/follow`, `DELETE /api/tasters/{id}/follow` | Bearer | Follow or unfollow a person by id |
| `GET /api/tasters/feed` | Bearer | What the people you follow have been up to |
| `GET /api/activity` | Visitor / User | The activity feed |
| `GET /api/social/notifications`, `POST /api/social/notifications/read` | Bearer | Read your notifications and mark them read |
| `GET /api/social/people`, `GET /api/social/lists`, `GET /api/social/proof`, `GET /api/social/trending-dishes` | Optional Bearer | People to follow, popular lists, places your people like, and trending dishes |
| `GET /api/lists/mine`, `POST /api/lists` | Bearer | Your lists, and making one |
| `GET /api/lists/{slug}` | Optional Bearer | Read a public list, or a private one of your own |
| `PATCH /api/lists/{slug}`, `DELETE /api/lists/{slug}` | Bearer | Rename or delete your list |
| `POST /api/lists/{slug}/items`, `DELETE /api/lists/{slug}/items/{businessSlug}` | Bearer | Add a place to your list or take it off |
| `POST /api/lists/{slug}/clone` | Bearer | Copy somebody's public list into your own |
| `GET/POST /api/businesses/{slug}/checkins`, `DELETE /api/checkins/{id}` | Bearer to write | Check-ins at a place |
| `GET/POST /api/businesses/{slug}/questions`, `POST /api/questions/{id}/withdraw` | Bearer to write | Questions about a place |
| `GET/POST /api/questions/{id}/answers`, `POST /api/answers/{id}/withdraw` | Bearer to write | Answers to a question |
| `GET /api/og/place/{slug}`, `GET /api/og/list/{slug}`, `GET /api/og/person/{handle}` | Public | Preview images for shared links |

## Ordering, Tracking, and Payments

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `POST /api/orders/quote` | Visitor / User | Price an order server-side without placing it |
| `POST /api/orders` | Visitor / User | Place an order with optional `placementKey` idempotency (`201` new, `200` replay, `409` conflict) |
| `GET /api/orders/attempts/{key}` | Visitor / User | Recover a placed order receipt after a lost response |
| `GET /api/orders/mine` | Visitor / User | Buyer's order history, newest first (100 per page). Pass `next_cursor` as `cursor` to read older orders. The first page includes rescue reservations. An optional `orderId` also returns the owned `returningOrder` or null for a payment return. |
| `GET /api/orders/track/{token}` | Token | Public tracking snapshot for one order |
| `GET /api/orders/track/{token}/route` | Token | Private OSRM road polyline to the current stop |
| `GET /api/orders/tracking/events` | `x-tracking-code` | Live SSE stream of order and stop updates |
| `POST /api/orders/track/{token}/delivery` | Token | Update dropoff option, delivery instructions, entrance/parking pins, or contact phone |
| `POST /api/orders/track/{token}/activity` | Token | Register a native Live Activity push token for live order updates |
| `GET/POST /api/orders/track/{token}/messages` | Token | Read or send buyer-courier messages on an active delivery |
| `POST /api/orders/track/{token}/photos`, `DELETE .../photos/{uuid}`, `POST .../guide-photo`, `GET /api/orders/photos/{uuid}` | Token | Upload, delete, or read buyer guide photos and delivery proof photos |
| `GET/POST /api/orders/track/{token}/adjustments`, `POST .../quote`, `POST .../{id}/pay`, `POST .../{id}/confirm` | Token | Quote, submit, and settle post-placement edits (tip, priority, items, delivery address) |
| `GET/POST /api/orders/track/{token}/rating` | Token | Read or submit a post-delivery order, dish, and courier rating |
| `GET /api/orders/track/{token}/review-code` | Token | SVG receipt QR code opening the public review form |
| `POST /api/orders/track/{token}/adjustments/{id}/native` | Token | Pay for an order change in the system browser |
| `GET /api/checkout/attempts/{key}` | Visitor / User | How a submitted checkout ended, by its placement key |
| `GET/POST /api/orders/{token}/issues` | Buyer | Report a problem with an order and follow the decision |
| `GET/POST /api/orders/{token}/kitchen-messages` | Buyer | Read or send messages with the kitchen |
| `POST /api/orders/{token}/substitutions/{uuid}/respond` | Buyer | Accept or decline a replacement the kitchen proposed |
| `GET /api/orders/reorder-shortcuts`, `POST /api/orders/{id}/reorder` | Visitor / User | Recent favourites, and rebuilding one at today's prices |
| `POST /api/orders/{id}/bundle` | Buyer | Order from a second place for the same delivery |
| `POST /api/orders/{id}/quick-rate` | Buyer | One-tap rating from the order list |
| `POST /api/orders/{id}/native-sheet` | Buyer | Payment details for the native payment sheet |
| `POST /api/groups`, `GET /api/groups/{code}` | Visitor / User | Start or read a shared group order at a restaurant (rate-limited 10/min on create) |
| `POST /api/groups/{code}/lines`, `POST .../lines/{id}/remove` | Visitor / User | Add, update, or remove lines in a group order |
| `POST /api/groups/{code}/name`, `POST .../status` | Visitor / User | Rename a group member or change group status (`open`, `locked`, `cancelled`) |
| `POST /api/groups/{code}/split` | Host | Lock dishes and checkout choices against the reviewed total |
| `GET /api/groups/{code}/split` | Host | Read all shares and the outstanding balance |
| `GET /api/groups/{code}/split/mine` | Participant | Read personal items, amount, receipt and group progress. Only the host sees checkout details and tracking |
| `POST /api/groups/{code}/split/{uuid}/card` | Share owner | Start or resume the bound sandbox payment. Send `{"cancel":true}` to cancel an unused setup or `{"verify":true}` to check an existing payment without starting one |
| `POST /api/groups/{code}/split/{uuid}/native` | Share owner | Open this share in the system browser using a signed link valid for 30 minutes. Canceling a card setup retires the link |
| `POST /api/groups/{code}/split/{uuid}/paid` | Share owner | Verify a submitted `paymentIntentId` with Stripe. Success returns `data.paid` |
| `POST /api/groups/{code}/split/place` | Host | Place one fully paid order and receive its tracking token |
| `GET /api/payment/notice` | Public | Reports whether Stripe sandbox checkout is configured |
| `POST /api/payment/{orderId}/intent` | Visitor / User | Create a Stripe sandbox PaymentIntent for an order |
| `POST /api/payment/confirm` | Visitor / User | Confirm a Stripe sandbox transaction |
| `POST /api/payment/{orderId}/native` | Visitor / User | Signed link that opens payment in the system browser |
| `POST /api/payment/native/intent`, `POST /api/payment/native/confirm` | Signed link | Start and confirm the payment behind that link |
| `POST /api/payment/order-webhook` | Stripe Sig | Signed webhook for Stripe Connect order settlement and reversals |

## Dine-In Tables and Split Check

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/table-sessions/{token}` | Table token | Resolve table QR, auto-open or join tab, return rounds and frozen bill |
| `POST /api/tabs/{id}/bill` | Table token | Freeze check with `single_payer`, `even`, or `by_item` split |
| `POST /api/tabs/{id}/bill/status` | Table token | Poll frozen bill payment progress |
| `POST /api/tabs/{id}/shares/{number}/checkout` | Table token | Start Stripe Checkout for one check share |
| `GET /api/dine-checkout/{reference}` | Visitor / User | Check dine-in share payment status |
| `POST /api/dine/billing/webhook` | Stripe Sig | Signed Stripe webhook settling dine-in shares |
| `GET/POST /api/businesses/{slug}/reservations` | Public / Visitor | Free table times, and booking one (10/hour) |
| `GET /api/reservations/mine`, `DELETE /api/reservations/{id}` | Visitor / User | Active bookings first, followed by 40 history entries. Pass `next_cursor` as `cursor` for older bookings. DELETE cancels one. |
| `GET/POST /api/businesses/{slug}/waitlist`, `DELETE /api/waitlist/{uuid}` | Public / Visitor | Join a walk-in waitlist or leave it |

## Farm Shares (CSA)

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/csa/{slug}/plans` | Public | List active CSA plans for a farm |
| `GET /api/csa/mine` | Visitor / User | List buyer's farm-share memberships |
| `POST /api/csa/join` | Visitor / User | Join a farm share (direct in demo or Stripe Checkout when billed) |
| `GET /api/csa/checkout/{checkoutId}` | Visitor / User | Poll Stripe Checkout status for a farm share |
| `POST /api/csa/mine/{id}/address` | Visitor / User | Update verified delivery address on a share |
| `POST /api/csa/{id}/{action}` | Visitor / User | `pause`, `resume`, or `cancel` a share |
| `POST /api/csa/billing/webhook` | Stripe Sig | Signed Stripe webhook for CSA subscription billing |

## Addresses and Accounts

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/addresses` | Visitor / User | List saved delivery addresses |
| `POST /api/addresses/confirm` | Visitor / User | Verify address against regional rooftop registry and sign 30-min token (20/min throttle) |
| `POST /api/addresses` | Visitor / User | Save a confirmed delivery address |
| `POST /api/addresses/{id}/remove` | Visitor / User | Delete a saved address |
| `GET /api/account` | Optional Bearer | Account summary and visitor state |
| `GET /api/me` | Bearer | Signed-in user, roles, permissions, operated businesses, courier profile, and allowed `surfaces` |
| `POST /api/account/link` | Bearer + Visitor | Merge current browser visitor history onto the signed-in account |
| `GET /api/account/export` | Bearer | Download everything the account holds |
| `DELETE /api/account` | Bearer | Delete the account |
| `POST /api/push/register`, `POST /api/push/unregister` | Visitor / User | Sign a phone up for its owner's orders and, with `businessIds` (permission `business.board`), the new orders of up to 50 kitchens; the answer names the kitchens it now rings for. Take it back by the phone's own `deviceId` or by its token |
| `GET /api/loyalty`, `POST /api/loyalty/{slug}/redeem` | Visitor / User | Punch cards, wallet credit and pass, and redeeming a full card |
| `GET /api/membership` | Bearer | What the Co-op Pass costs and where the caller's own pass stands: active, renewing, ending or unpaid |
| `POST /api/membership/activate`, `POST /api/membership/cancel` | Bearer | Buy or confirm the Co-op Pass, and end it |
| `GET /api/referrals`, `GET/POST /api/referrals/code`, `POST /api/referrals/redeem` | Visitor / User | Referral rewards, your code, and using someone else's |

## Merchant Management

All merchant endpoints require a bearer token, the matching role permission, and team membership on `{slug}`:

| Method and path | Permission | Purpose |
| --- | --- | --- |
| `GET /api/merchant/{slug}/board` | `business.board` | Kitchen orders board and pending reviews |
| `POST /api/merchant/orders/{id}/status` | `business.board` | Advance or cancel an order on the board |
| `GET /api/manage/{slug}` | `business.manage` | Full management payload for a business |
| `GET /api/manage/{slug}/item-editor` | `business.manage` | Load item editor payload |
| `POST /api/manage/{slug}/items` | `business.manage` | Create a menu item (supports `requestId`) |
| `POST /api/manage/{slug}/items/{id}` | `business.manage` | Quick-update price, description, or availability |
| `POST /api/manage/{slug}/items/{id}/details` | `business.manage` | Save full item details |
| `POST /api/manage/{slug}/items/{id}/archive` | `business.manage` | Archive or restore a menu item |
| `GET/POST /api/manage/{slug}/items/{id}/options` | `business.manage` | Read or save modifier groups (revision-checked) |
| `GET/POST /api/manage/{slug}/menu-availability` | `business.manage` | Read or save scheduled item/category windows |
| `POST /api/manage/{slug}/hours` | `business.manage` | Save split opening hours per weekday |
| `POST /api/manage/{slug}/fulfilment` | `business.manage` | Toggle delivery, pickup, dine-in, and self-delivery |
| `GET/POST /api/manage/{slug}/promos`, `POST .../promos/{id}` | `business.manage` | List, create, or update merchant promo codes |
| `GET/POST /api/manage/{slug}/tables`, `POST .../tables/{id}` | `business.manage` | List, add, edit, or rotate dining tables |
| `GET /api/manage/{slug}/codes` | `business.codes` | Printable SVG QR codes for every active table |
| `GET /api/manage/{slug}/review-code` | `business.manage` | Printable SVG review QR code for the counter |
| `GET /api/manage/{slug}/dine-tabs`, `POST .../dine-tabs/{id}/close` | `business.manage` | Inspect dining tabs and close empty open tabs |
| `POST /api/manage/{slug}/dine-tabs/{id}/shares/{number}/close` | `business.manage` | Close an unpaid table share as `paid_directly` or `written_off` |
| `GET /api/manage/{slug}/dine-payments`, `POST .../dine-payments/{id}/refund` | `business.manage` | View paid dine-in shares and initiate share refunds |
| `GET /api/manage/{slug}/shares` | `shares.manage` | View farm CSA season, members, and packing holds |
| `GET /api/manage/{slug}/stripe-connect`, `POST .../onboarding` | Team owner | Inspect Stripe Connect readiness and start/resume onboarding (5/min rate limit) |
| `POST /api/manage/{slug}/profile` | `business.manage` | Save the place's public profile |
| `POST /api/manage/{slug}/tables/bulk`, `POST .../layout` | `business.manage` | Add several tables at once, or save the floor plan |
| `POST /api/manage/{slug}/shares/plans`, `POST .../plans/{id}` | `shares.manage` | Create or edit a farm-share plan |
| `GET /api/merchant/{slug}/kitchen-status`, `POST .../busy-mode` | `business.board` | Kitchen load, and pausing or slowing new orders |
| `GET /api/merchant/{slug}/orders/{id}/ticket` | `business.board` | Printable kitchen ticket |
| `GET/POST /api/merchant/{slug}/orders/{id}/kitchen-messages` | `business.board` | Messages with the buyer |
| `POST /api/merchant/{slug}/orders/{id}/substitutions`, `GET .../{item}/choices`, `POST .../{uuid}/withdraw` | `business.board` | Propose a replacement, list what could replace an item, or take a proposal back |
| `GET /api/merchant/{slug}/reservations`, `POST .../{uuid}/status` | `business.board` | Table bookings for today onward. Filter with `date=YYYY-MM-DD` and pass `nextCursor` as `after` for another 200 rows. POST updates seating status. |
| `GET /api/merchant/{slug}/waitlist`, `POST .../toggle`, `POST .../{uuid}/status` | `business.board` | Run the walk-in waitlist |
| `GET /api/merchant/{slug}/surplus/reservations`, `POST .../redeem` | `business.board` | Reserved rescue bags, and handing one over |
| `POST /api/merchant/{slug}/surplus/pickups/{operation}` | `business.board` | `verify` or `collect` a rescue bag by its pickup code |
| `POST /api/merchant/{slug}/surplus` | `business.manage` | Publish a rescue bag |
| `POST /api/merchant/{slug}/printer` | `business.manage` | Kitchen printer settings |
| `GET /api/merchant/{slug}/analytics` | `business.manage` | Sales and repeat-customer figures |
| `POST /api/merchant/{slug}/menu/import-preview`, `POST /api/merchant/{slug}/menu/import-apply` | `business.manage` | Check a menu file, then import it |
| `GET/POST /api/merchant/{slug}/photos`, `DELETE .../{uuid}` | `business.manage` | The place's photos |
| `POST /api/merchant/{slug}/loyalty`, `POST /api/merchant/{slug}/story` | `business.manage` | Punch-card program and the place's story |
| `GET /api/merchant/{slug}/referrals`, `POST .../invite` | `business.manage` | Invite another restaurant |
| `GET/POST /api/merchant/{slug}/features` | `business.manage` | Turn optional features on or off for the place |
| `GET /api/claims/search`, `POST /api/businesses/claim-new`, `POST /api/claims/verify` | Public | Find a listing to claim, list a missing place, and verify a claim |
| `POST /api/partner/inquiries` | Public | Ask about becoming a partner (5/min) |

## Courier Console and Earnings

| Method and path | Auth / Scope | Purpose |
| --- | --- | --- |
| `GET /api/courier/{id}/console` | Matching courier | Shift state, vehicle type, active offer, open stops, daily stats |
| `POST /api/courier/{id}/shift` | Matching courier | Toggle online/offline shift |
| `POST /api/courier/{id}/vehicle` | Matching courier | Set `bicycle` or `motor_vehicle` |
| `POST /api/delivery-offers/{id}/respond` | Signed-in courier | Accept or decline a pending delivery offer |
| `POST /api/courier/stops/{id}/{action}` | Matching courier | Advance active stop (`start`, `complete`, `fail`) |
| `POST /api/courier/{id}/stops/{stopId}/photo` | Matching courier | Upload a proof-of-delivery photo for a stop |
| `GET/POST /api/courier/{id}/orders/{orderId}/messages` | Matching courier | Read or send messages with the buyer on an active delivery |
| `POST /api/courier/{id}/ping` | Matching courier | Submit a single live GPS ping |
| `POST /api/courier/{id}/pings` | Matching courier | Submit an offline batch of GPS pings |
| `GET/POST /api/courier/{id}/offer-notifications`, `POST .../unsubscribe` | Matching courier | Alerts for new delivery offers |
| `POST /api/offer-devices/{deviceId}/revoke` | Device id | Stop offer alerts on a device that is signed out |
| `GET/POST /api/courier/{id}/connect` | Matching courier | Payout account status and Stripe onboarding. `couriers.manage` can read it |
| `POST /api/courier-invitation/preview`, `POST .../accept` | Bearer | Preview and accept a courier market invitation |
| `GET /api/money/{partyType}/{id}` | Own party or `earnings.read.all` | Paginated ledger statement (`business`, `courier`, `platform`, `tax`) |

## Operations and Administration

| Method and path | Permission | Purpose |
| --- | --- | --- |
| `GET /api/admin/guards` | `guards.read` | Run and return the six automated safety guards. Optional `locale` (`en`, `de`, `nl`) selects the language of the report. |
| `GET /api/admin/server-setup` | `guards.read` | Name the production settings that are still missing, such as mail, off-site backups and push. Values are never returned. |
| `GET /api/admin/listings` | `listings.curate` | Search listings for curation with `q`. The response returns up to 60 rows in `data` and a `nextCursor`. Pass that cursor as `after` with the same search to get the next page. A null cursor marks the final page. |
| `GET/POST /api/admin/listings/{slug}/details` | `listings.curate` | Read or edit listing details with revision check |
| `POST /api/admin/listings/{slug}/{action}` | `listings.curate` | `hide` or `restore` a listing |
| `GET /api/admin/listings/{slug}/merge` | `listings.curate` | Preview duplicate merge candidates |
| `POST /api/admin/listings/{slug}/merge` | `listings.merge` | Permanently merge a duplicate listing into a target |
| `GET /api/claims`, `POST /api/claims/{id}/{decision}` | `claims.read` / `claims.decide` | Review and approve or reject claims |
| `GET /api/admin/markets`, `POST /api/admin/markets/{id}/orders` | `markets.read` / `markets.manage` | Inspect markets and pause/resume new orders |
| `GET /api/couriers-list` | `earnings.read.all` | List all couriers for operations |
| `GET /api/admin/courier-coverage`, `POST .../courier-coverage/{courier}/{market}` | `couriers.manage` | View courier capacity and assign/remove market coverage |
| `GET/POST /api/admin/courier-invitations`, `GET .../{id}/link`, `POST .../{id}/revoke` | `couriers.invite` | Manage courier onboarding invitations |
| `GET /api/admin/delivery-issues` | `deliveries.read.issues` | List failed or interrupted delivery stops |
| `POST /api/admin/delivery-assignments/{id}/release` | `deliveries.retry` | Release an unstarted courier assignment |
| `POST /api/admin/delivery-issues/{stop}/retry` | `deliveries.retry` | Authorize a replacement pickup |
| `POST /api/admin/delivery-issues/{stop}/cancel`, `POST .../retry-refund` | `deliveries.cancel` | Cancel an undeliverable order and reconcile refunds |
| `GET /api/admin/impersonation/users` | Verified platform super-admin | List accounts eligible for a support session |
| `POST /api/admin/impersonation/start` | Verified platform super-admin | Start a support session for a selected account with a reason |
| `POST /api/admin/impersonation/stop` | Browser support session | End the session and clear its cookie |
| `GET /api/admin/farm-box-holds` | `shares.review_holds` | List grouped CSA packing holds |
| `GET /api/admin/cancellation-payments`, `POST .../{id}/retry` | `payments.review` | Review and retry cancelled-order payment reconciliations |
| `GET /api/admin/dine-refunds`, `POST .../{id}/recheck` | `payments.review` | Review and recheck dine-in share refunds |
| `POST /api/admin/dine-refunds/{id}/settled` | `payments.review` | Record that a refund Stripe cannot carry out was paid back another way |
| `GET /api/admin/marketplace-overview` | Read access to every queue it counts | Counts for the operations home page |
| `POST /api/admin/marketplace-config` | `markets.manage` | Save marketplace features and limits |
| `GET /api/admin/review-flags`, `POST .../{id}/decide` | `listings.curate` | Decide reported reviews |
| `GET /api/admin/review-holds`, `POST .../{id}/decide` | `listings.curate` | Decide reviews held before publication |
| `POST /api/admin/restaurant-handovers/{id}/recover` | `deliveries.recover` | Recover an order stuck at restaurant handover |
| `GET /api/admin/issues`, `POST .../{id}/decide`, `POST .../{id}/recheck` | `payments.review` | Order problems buyers reported, and their refunds |
| `GET /api/admin/issues/{id}/settlement`, `POST .../settlement/resolve` | `payments.review` | Who bears the cost of an approved refund |
| `GET /api/admin/cancellation-payments/by-order/{id}`, `GET /api/admin/cancellation-payments/{id}/refund-evidence` | `payments.review` | One cancellation's payment, and proof of its refund |
| `GET /api/admin/unplaced-group-payments` | `payments.review` | Group payments whose order was never placed |
| `GET /api/admin/wallet-transfers`, `POST .../{id}/recheck` | `payments.review` | Transfers that pay merchants for wallet credit |
| `GET /api/admin/payment-reversals`, `POST .../{id}/handled` | `payments.review` | Card disputes and refunds made in the Stripe dashboard |
| `GET /api/admin/destination-settlements`, `POST .../{id}/recheck` | `payments.review` | Card settlements with linked merchants |
| `GET /api/admin/connect-transfer-balance` | `payments.review` | Platform balance available for transfers |
| `GET /api/money/balances` | `earnings.read.all` | Outstanding ledger balances for every party |
| `POST /api/money/{partyType}/{id}/payout` | `payouts.record` | Record an idempotent payout for a business or courier |

## Service

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/csrf` | Public | Sets the CSRF cookie a browser form sends back |
| `POST /api/csp-report` | Public | Receives Content-Security-Policy reports (30/min) |
| `GET /api/health`, `GET /api/health/live`, `GET /api/health/ready` | Public | Health of the services, for monitoring |
