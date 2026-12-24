import { log } from '@stacksjs/cli'
import { db } from '@stacksjs/database'

/** Clear demo data in foreign key order inside the reset transaction. */
export async function clearDemoRows(): Promise<void> {
  const tables = [
    'demo_seed_batches',
    // The social layer first: it points at users and businesses both.
    'place_answers',
    'place_questions',
    'curated_list_items',
    'curated_lists',
    'taster_follows',
    'profiles',
    'business_hours',
    'business_photos',
    'review_photos',
    'review_votes',
    'claims',
    'listing_merges',
    'favorites',
    'place_checkins',
    'social_notifications_read',
    'surplus_reservation_details',
    'surplus_reservations',
    'surplus_bags',
    'merchant_referrals',
    'delivery_assignment_releases',
    'delivery_offers',
    'delivery_cancellations',
    'delivery_retries',
    'delivery_stops',
    'license_keys',
    'order_idempotency',
    'order_loyalty_redemptions',
    'order_item_modifiers',
    'order_issue_reimbursements',
    'order_wallet_transfer_reversals',
    'order_connect_payments',
    'order_wallet_restorations',
    'order_wallet_allocations',
    'store_credits',
    'payments',
    'transactions',
    'ledger_entries',
    'cart_items',
    'loyalty_rewards',
    'modifiers',
    'product_units',
    'product_variants',
    'reviews',
    'waitlist_products',
    'csa_invoices',
    'csa_enrollments',
    'csa_boxes',
    'csa_subscriptions',
    'courier_pings',
    'driver_pings',
    'business_reviews',
    'order_items',
    'group_order_lines',
    // Marketing: sends point at campaigns, memberships at both the list and
    // the subscriber.
    'campaign_sends',
    'campaign_variants',
    'campaigns',
    'email_list_subscribers',
    'email_lists',
    'subscriber_emails',
    'subscribers',
    'social_posts',
    'carts',
    'modifier_groups',
    'csa_plans',
    'delivery_routes',
    'orders',
    'group_orders',
    'coupons',
    'payment_reversals',
    'dine_share_refunds',
    'dine_tab_shares',
    'tabs',
    'tables',
    'courier_markets',
    'courier_invitations',
    'couriers',
    'products',
    'categories',
    'business_connect_accounts',
    'surplus_reservation_details',
    'surplus_reservations',
    'surplus_bags',
    'businesses',
    'markets',
    // The people. A customer row is created for every visitor who orders, so
    // these accumulate across seeds until something removes them.
    'addresses',
    'gift_cards',
    'waitlist_restaurants',
    'customers',
    // Accounts and the tenancy around them.
    'team_members',
    'team_invitations',
    'teams',
    'user_roles',
    'user_permissions',
    'role_permissions',
    'roles',
    'permissions',
  ]

  for (const table of tables) {
    try {
      await db.deleteFrom(table as never).execute()
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      // The framework can expose optional tables the app has never migrated.
      // Other errors abort the reset and roll back all completed deletes.
      if (/no such table/i.test(message))
        continue

      throw new Error(`Could not clear ${table}: ${message}`)
    }
  }

  /*
   * The demo's own accounts, and only those.
   *
   * `users` is not in the list above and should not be: somebody who signed up
   * on a running demo has an account that this command has no business
   * deleting. The seeded ones are recognisable - every address is on
   * `.test`, a domain reserved by RFC 2606 precisely so it can never be a
   * real one - and they have to go, or a name changed in ACCOUNTS is a name
   * the database keeps forever.
   */
  const demoUsers = await db.selectFrom('users')
    .where('email', 'like', '%.test')
    .select(['id'])
    .execute() as Array<{ id: number }>

  for (const user of demoUsers) {
    await db.deleteFrom('users').where('id', '=', Number(user.id)).execute()
  }

  log.info(`Cleared ${tables.length} tables and ${demoUsers.length} demo accounts`)
}
