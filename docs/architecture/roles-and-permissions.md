# Roles, Teams, and Accounts

Tipami separates **optional customer identity** from **strict role- and team-scoped operator authorization**.

## Optional Buyer Accounts and Guest Tokens

Customers never have to sign up to browse, save places, place demo orders, follow a delivery, or write a partner review:

- **Guest browser token (`x-visitor`):** The browser mints and stores a random visitor token used to scope guest favorites, delivery addresses, orders, reviews, and CSA shares.
- **Bearer sessions:** Signing in or registering via Stacks auth (`/login`, `/register`) issues a bearer token stored in `tipami.auth` on web and in native OS secure storage inside Craft iOS/Android shells. The API resolves tokens through `@stacksjs/auth`'s `findToken()`, which hashes the plaintext bearer before lookup and rejects revoked or expired tokens.
- **Linking guest history (`POST /api/account/link`):** When a guest signs in or creates an account, Tipami links their browser's visitor history onto their user account so everything carries across web, mobile, and desktop devices.

### Optional Social Sign-In

Google and Apple OAuth sign-in can be enabled via environment secrets (`app/Actions/Auth/SocialCallbackAction.ts`):

| Provider | Required secrets | Registered callback URL |
| --- | --- | --- |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://tipami.org/auth/google/callback` |
| Apple | `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` | `https://tipami.org/auth/apple/callback` |

`APPLE_PRIVATE_KEY` holds the Sign in with Apple `.p8` key contents. The production deploy workflow automatically verifies advertised providers and redirect URLs before marking a deploy healthy.

## Two-Part Operator Authorization

Every operator action answers two separate questions (`app/Permissions.ts` and `app/Actions/Account/access.ts`):

1. **Role permission (what kind of account is this?):** Declared in source via `defineRolePermissions()` on guard `web`, while role assignments live in Stacks' RBAC tables.
2. **Team membership (whose business is this?):** Every partner business belongs to a team (`businesses.team_id`), and staff belong to `team_members`. A merchant permission alone never grants access to another merchant's menu, kitchen board, table codes, or statement.

Similarly, courier routes resolve `couriers.user_id` and reject any request whose path courier ID does not match the signed-in courier. Unauthenticated requests receive `401 Unauthorized`; authenticated requests lacking permission or tenancy receive `403 Forbidden`.

## Roles and Permissions Matrix

Tipami defines seven roles in `app/Permissions.ts` (for ready-to-use seeded logins for each non-admin role, see [Dummy Test Accounts](/getting-started/test-accounts)):

| Role | Summary |
| --- | --- |
| `admin` | Full platform administration, Stacks Dashboard access, marketplace operations, listing merges, market order pauses, and courier invitations |
| `demo-operator` | Operates the marketplace storefront screens (guards, listings, claims, delivery issues, farm holds, payment review, balances, payouts) without holding framework-level `admin` privileges |
| `merchant` | Runs one or more restaurants, cafes, bakeries, bars, home kitchens, or shops: orders board, menu/hours/tabs management, table codes, own earnings |
| `farmer` | Everything a `merchant` holds plus `shares.manage` for seasonal CSA plans, members, and packing boxes |
| `kitchen` | Works the orders board (`business.board`) of an assigned kitchen without menu editing or earnings access |
| `courier` | Courier console (shift, vehicle, offers, stops, GPS pings) and own earnings |
| `customer` | Places orders, saves favorites, writes partner reviews, and joins farm shares (included in every role except `kitchen`) |

### Complete Permission Reference

| Permission | Roles | Description |
| --- | --- | --- |
| `guards.read` | `admin`, `demo-operator` | View the six automated marketplace safety guards |
| `listings.curate` | `admin`, `demo-operator` | Edit, hide, or restore listings and compare merge candidates |
| `listings.merge` | `admin` | Permanently merge duplicate directory listings |
| `markets.read` | `admin`, `demo-operator` | View active markets and order pause state |
| `markets.manage` | `admin` | Pause and resume new orders and CSA sign-ups in a market |
| `claims.read` | `admin`, `demo-operator` | View business ownership and removal claims |
| `claims.decide` | `admin`, `demo-operator` | Approve or reject claims |
| `couriers.manage` | `admin`, `demo-operator` | Manage courier market assignments |
| `couriers.invite` | `admin` | Issue and revoke courier onboarding invitations |
| `deliveries.read.issues` | `admin`, `demo-operator` | Inspect failed delivery stops and courier reports |
| `deliveries.retry` | `admin`, `demo-operator` | Release unstarted assignments or dispatch replacement pickups |
| `deliveries.cancel` | `admin`, `demo-operator` | Cancel undeliverable orders and reconcile refunds |
| `payments.review` | `admin`, `demo-operator` | Review and recheck cancelled-order and dine-in refunds |
| `shares.review_holds` | `admin`, `demo-operator` | View grouped farm-box packing holds |
| `business.manage` | `merchant`, `farmer` | Edit menu, modifiers, availability, hours, fulfilment, and tabs for owned businesses |
| `business.board` | `merchant`, `farmer`, `kitchen` | Work the kitchen orders board for owned or assigned businesses |
| `business.codes` | `merchant`, `farmer` | View and print table QR codes for owned dine-in businesses |
| `shares.manage` | `farmer` | View and manage CSA season plans, members, and boxes for owned farms |
| `earnings.read.own` | `admin`, `demo-operator`, `merchant`, `farmer`, `courier` | Read own party ledger statement |
| `earnings.read.all` | `admin`, `demo-operator` | Read every party's balance sheet and courier roster |
| `payouts.record` | `admin`, `demo-operator` | Record a payout against a business or courier balance |
| `courier.console` | `courier` | Operate shifts, offers, stops, and GPS pings |
| `orders.place` | All roles | Place delivery, pickup, or dine-in orders |
| `reviews.write` | All roles | Write reviews on partner businesses |
| `favorites.write` | All roles | Save and unsave places |

### The Public Demo Operator Works Only on Demo Data

The README publishes the `demo-operator` login so anybody can try the marketplace screens. Its permissions are the operations ones above, but the people behind a real listing, order, claim, review or balance never agreed to be part of a demonstration, so every route that role reaches confines it server-side (`app/Actions/Account/demo-scope.ts`):

- **Demo data** is a partner business the seed invented (`database/data/businesses.ts`), the orders, deliveries, support claims, group orders, reviews and dine-in refunds at one, a courier whose account is a seeded `@tipami.test` address, and a listing claim filed from a reserved address (`.test`, `.invalid`, `example.com`).
- **Lists** (claims, support issues, delivery issues and handovers, courier coverage and assignments, payment review queues, balances, the courier roster, listings, review reports and held reviews, farm packing holds) show the demo operator only demo rows, and the marketplace overview counts only those.
- **Details and actions** on anything else (a real statement, payout account, settlement, refund evidence, listing, review decision, retry, release, recheck, coverage change) answer `403` with `code: demo_scope`. The platform's own statement and tax pile are never demo data.
- **Money** does not move at all from this account while `TIPAMI_STRIPE_MODE=live`, the demo's own included, and the platform's Stripe balance is hidden then.
- **Dashboard:** the demo operator signs in to the dashboard for the Marketplace screens, but the generic model pages (`/models`), the home and activity feed (`/dashboard`) and error monitoring (`/api/monitoring`) are an administrator's (`config/dashboard.ts`).

An `admin` is never confined, including one who also holds `demo-operator`.
