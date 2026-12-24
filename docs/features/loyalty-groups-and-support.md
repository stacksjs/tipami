---
title: Loyalty, Group Orders, and Self-Service Support
description: Tipami punch cards, store credit wallet, Tipami Pass, referrals, split-pay group orders, 1-tap reorder, kitchen chat, and self-service issue resolution.
---

# Loyalty, Group Orders, and Self-Service Support

Tipami pairs zero-commission neighborhood ordering with retention and support tools that help independent kitchens build lasting regular relationships.

![Your orders, 1-tap reorder, and Tipami wallet](/screens/orders/customer-desktop.png)

## Loyalty Punch Cards and Store Credit Wallet

Every partner merchant can configure a direct loyalty punch card from `/manage` (`POST /api/merchant/{slug}/loyalty`) without platform markups:

- **Configurable milestones:** Merchants set the order count target (`target_stamps`), reward value in cents (`reward_cents`), and minimum qualifying order subtotal (`min_order_cents`).
- **Automatic stamping:** Delivered orders increment the buyer's punch card progress (`GET /api/loyalty`).
- **One-click redemption:** Once a card reaches its target, the buyer clicks **Redeem** on `/orders` (`POST /api/loyalty/{slug}/redeem`) to mint a store credit grant in the Tipami wallet. The restaurant pays for the reward. A card with a minimum order is redeemed at checkout instead, on an order that meets it.
- **Wallet checkout** shows eligible credit in order quotes (`walletCreditAvailableCents`) on web, iOS, and Android. Buyers can cover the full order with credit or pay the remainder by card. For a linked Stripe Connect merchant, Tipami settles the merchant proceeds separately.

## Co-op Pass and Referrals

- **Co-op Pass (`GET /api/membership`, `POST /api/membership/activate`, `POST /api/membership/cancel`):** A flat monthly membership, sold by the month only, that waives the base delivery fee on qualifying partner orders and lowers service fees, while still paying couriers 100% of their delivery compensation and tips. Buy it on a place page or in the account, which also shows the renewal date, a failed payment, and the way to cancel.
- **Referral rewards:** Open Referral rewards in Orders on the web or in the mobile app. Choose USD or EUR, generate a code, and copy it to share. The invited buyer can apply it after completing their first order with a subtotal of at least $20 or €20 in the code’s currency. Both wallets receive $10 or €10. The API uses `GET /api/referrals`, `POST /api/referrals/code`, and `POST /api/referrals/redeem`. If that first order is later refunded in full, both credits are taken back.

## One-Tap Reorder Shortcuts

Returning buyers see their recent favorite orders in a dedicated **Order again in one tap** strip at the top of `/orders` (`GET /api/orders/reorder-shortcuts`):

- Clicking **Reorder** calls `POST /api/orders/{id}/reorder`, which checks live menu item availability and current server prices before rebuilding the basket lines.
- The basket keeps your item notes and your previous delivery or pickup choice when the restaurant still offers it. Reordering a table meal uses the restaurant’s current checkout options. Choose a new time for scheduled orders.
- Any discontinued or out-of-stock item is clearly flagged instead of failing silently at checkout.

## Split-Pay Group Delivery Orders

Group ordering (`app/Actions/Order/group.ts`, `routes/orders.ts`) lets offices, families, and friend groups share one pickup or delivery order.

- **Host-managed or split-pay:** The host starts a group on `/places/{slug}` and shares `/places/{slug}?group={code}`. Each participant adds dishes under their own name.
- On the web and in the app, **Split by dishes** divides the server quote across diners. Each pays for their dishes and a proportional share of extras. The [group checkout guide](./ordering-and-checkout.md#group-orders) covers reopening, payment recovery and placement.
- **Kitchen ticket labeling:** Once placed, every item on the kitchen board and printed thermal ticket displays the participant's name so bags can be labeled accurately.

## Substitutions, Kitchen Chat, and Order Support

![Live order tracking and self-service support](/screens/track/guest-desktop.png)

When something goes wrong during prep or after drop-off, buyers and kitchens resolve it directly inside `/track`:

- **Item substitutions (`POST /api/merchant/{slug}/orders/{id}/substitutions`, `POST /api/orders/{token}/substitutions/{uuid}/respond`):** If an ingredient sells out mid-shift, the kitchen proposes a replacement dish or partial item cancellation; the buyer approves or declines live from tracking.
- **Direct kitchen and courier messaging:** A thread with the kitchen (`GET/POST /api/orders/{token}/kitchen-messages`) and one with the courier while the delivery is active (`GET/POST /api/orders/track/{token}/messages`).
- **Self-service issue reporting** lets buyers select affected items, attach optional photos, and request a refund or new Tipami credit from tracking (`POST /api/orders/{token}/issues`). An approved refund goes back to the original payment methods. Tipami refunds the remaining card amount first and restores the rest to the original wallet grants. Tracking shows how much returned to the wallet. Credit is charged to whoever caused the problem, the same way a refund is.
