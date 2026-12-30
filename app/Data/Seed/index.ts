import { log } from '@stacksjs/cli'
import { db, getDatabaseDialect, sqliteWriteOptions } from '@stacksjs/database'
import { seedAccounts } from './accounts'
import { seedBusinesses, seedMarkets, seedMenus, seedPromoCodes, seedTables } from './catalog'
import { seedCouriers } from './couriers'
import { seedCsaMembers, seedCsaPlans } from './csa'
import { seedTipamiFeaturesBatch } from './features'
import { seedAbandonedCarts, seedMarketingSurface } from './marketing'
import { seedOrders } from './orders'
import { migrateDemoAccounts, reconcileDemoCourierVehicles, reconcileDemoKitchenAccess, reconcileDemoOperator, reconcileMissingDemoAccounts, restoreDemoCredentials, seedNewDemoCourier } from './reconcile'
import { clearDemoRows } from './reset'
import { seedReviews } from './reviews'
import { seedSocialBatch } from './social'

/*
 * The demo seed, by batch.
 *
 * `app/Commands/Seed.ts` is the `seed:demo` command and nothing else; the data
 * and the steps that write it live here, one module per batch:
 *
 * - `catalog`   markets, businesses, menus, promo codes, tables (LA and NRW)
 * - `reviews`   partner reviews, the rating aggregate, seeded reviewers
 * - `accounts`  roles, the demo accounts and their teams
 * - `couriers`  the courier fleet
 * - `orders`    order history, placed through the checkout path
 * - `csa`       farm shares and their members
 * - `marketing` abandoned carts, the email list, social posts
 * - `social`    the `community-v1` batch (tasters, lists, follows, Q&A)
 * - `features`  the `tipami-features-v1` batch (stories, stamps, rescue bags)
 * - `reconcile` idempotent fix-ups applied to an already seeded deployment
 * - `reset`     the `--fresh` delete, in foreign key order
 */

export interface SeedDemoOptions {
  fresh?: boolean
  ifEmpty?: boolean
}

/**
 * Deploys use --if-empty to initialize a fresh marketplace and apply new demo
 * batches once without rewriting earlier records.
 */
export async function runSeedDemo(options: SeedDemoOptions): Promise<void> {
  if (options.fresh && options.ifEmpty)
    throw new Error('Choose either --fresh or --if-empty.')

  if (options.ifEmpty) {
    await db.transaction(async () => {
      await migrateDemoAccounts()
      const listing = await db.selectFrom('businesses').select(['id']).executeTakeFirst()

      if (listing) {
        await reconcileDemoOperator()
        await reconcileDemoKitchenAccess()
        await reconcileDemoCourierVehicles()
        await seedNewDemoCourier()
        await reconcileMissingDemoAccounts()
        await restoreDemoCredentials()
        await seedSocialBatch()
        await seedTipamiFeaturesBatch()
        log.info('Marketplace already initialized. Keeping existing orders and listings.')
        return
      }

      await seedDemo()
    }, sqliteWriteOptions())
    return
  }

  if (options.fresh) {
    // Replacing existing rows keeps a large savepoint journal through all
    // 600 orders. Let this CLI connection spill it to disk so a reset stays
    // atomic without holding every changed page in memory.
    if (getDatabaseDialect() === 'sqlite')
      await db.unsafe('PRAGMA temp_store = FILE').execute()

    await db.transaction(async () => {
      await clearDemoRows()
      await seedDemo()
    }, sqliteWriteOptions())
    return
  }

  await db.transaction(async () => {
    await migrateDemoAccounts()
    await reconcileDemoCourierVehicles()
    await restoreDemoCredentials()
  }, sqliteWriteOptions())

  await seedDemo()
}

async function seedDemo(): Promise<void> {
  const marketIds = await seedMarkets()
  const businessIds = await seedBusinesses(marketIds)
  const menuItems = await seedMenus(businessIds)
  await seedPromoCodes(businessIds)
  const reviewCount = await seedReviews(businessIds)
  const tableCount = await seedTables(businessIds)
  const courierCount = await seedCouriers(marketIds)
  const planCount = await seedCsaPlans(businessIds)
  const memberCount = await seedCsaMembers()
  const history = await db.transaction(seedOrders, sqliteWriteOptions())
  const people = await seedAccounts(businessIds)
  await reconcileDemoKitchenAccess()
  await seedSocialBatch()
  await seedTipamiFeaturesBatch()
  const carts = await seedAbandonedCarts()
  const marketing = await seedMarketingSurface()

  log.success(`Seeded ${Object.keys(businessIds).length} businesses, ${menuItems} menu items, ${reviewCount} reviews, ${tableCount} tables, ${courierCount} couriers, ${planCount} CSA shares (${memberCount} members), ${history.orders} orders (${history.dispatched} ready for courier demos, ${history.completed} completed), ${people.accounts} accounts across ${people.teams} teams, ${carts.carts} abandoned carts (${carts.recovered} recovered), ${marketing.lists} email list (${marketing.subscribers} subscribers), ${marketing.posts} social posts`)
}
