import { syncRoles } from '@stacksjs/auth'
import { log } from '@stacksjs/cli'
import { db } from '@stacksjs/database'
import { env } from '@stacksjs/env'
import { makeHash, verifyHash } from '@stacksjs/security'
import { TASTERS } from '../../../database/data/social'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../Actions/Account/surfaces'
import { offerReadyDeliveries } from '../../Actions/Delivery/dispatch'
import { demoKitchenRoster, seedDemoKitchenAccess } from '../../Actions/Merchant/demo-kitchen-access'
import { GUARD } from '../../Permissions'
import { ACCOUNTS, addTeamMember, ensureTeam, GERMAN_COURIER, seedAccountUser, seedRoles } from './accounts'
import { DEMO_COURIER_LICENSE, DEMO_COURIER_PHONE, DEMO_COURIERS, GERMAN_VEHICLE, seedCourier } from './couriers'

export async function reconcileDemoKitchenAccess(): Promise<void> {
  const encoded = env.TIPAMI_DEMO_KITCHEN_ROSTER_BASE64 ?? ''
  const roster = demoKitchenRoster(Buffer.from(encoded, 'base64').toString('utf8'))
  if (!roster.size)
    return

  await seedRoles()
  const result = await seedDemoKitchenAccess(roster)
  if (result.created)
    log.info(`Provisioned ${result.created} demo kitchen accounts.`)
  if (result.skipped)
    log.warn(`Skipped ${result.skipped} demo kitchen accounts because an identity or team needs review.`)
}

export async function migrateDemoAccounts(): Promise<void> {
  for (const { email } of ACCOUNTS) {
    const previousEmail = email.replace('@tipami.test', '@smakelo.test')
    const user = await db.selectFrom('users').where('email', '=', previousEmail).select('id').executeTakeFirst()
    if (!user)
      continue

    await db.updateTable('users')
      .set({ email, password: await makeHash(DEMO_PASSWORD) })
      .where('id', '=', Number(user.id))
      .execute()
  }
}

/**
 * Put the published accounts back to the sign-in the docs print.
 *
 * The app refuses to change them (app/Actions/Account/demo-account-guard.ts).
 * This repairs one that was changed before that, or by hand: its password, a
 * second factor and any passkey nobody else holds. The kitchen roster is left
 * out, because each of those has a password of its own.
 */
export async function restoreDemoCredentials(): Promise<number> {
  const emails = [...ACCOUNTS, ...TASTERS].map(account => account.email)
  const users = await db.selectFrom('users').where('email', 'in', emails)
    .select(['id', 'password', 'two_factor_enabled', 'disabled_at']).execute() as Array<{ id: number, password: string, two_factor_enabled: unknown, disabled_at: string | null }>

  let restored = 0
  for (const user of users) {
    const removed = await db.deleteFrom('passkeys').where('user_id', '=', Number(user.id)).executeTakeFirst() as { numDeletedRows?: bigint | number } | undefined
    const passwordKept = await verifyHash(DEMO_PASSWORD, String(user.password)).catch(() => false)
    if (passwordKept && !Number(user.two_factor_enabled) && !user.disabled_at) {
      restored += Number(removed?.numDeletedRows ?? 0) > 0 ? 1 : 0
      continue
    }

    await db.updateTable('users').set({
      ...(passwordKept ? {} : { password: await makeHash(DEMO_PASSWORD) }),
      two_factor_enabled: 0,
      two_factor_secret: null,
      two_factor_last_used_step: null,
      disabled_at: null,
    } as never).where('id', '=', Number(user.id)).execute()
    restored += 1
  }
  if (restored)
    log.info(`Restored the published sign-in of ${restored} demo accounts.`)
  return restored
}

export async function reconcileDemoOperator(): Promise<void> {
  const user = await db.selectFrom('users').where('email', '=', DEMO_OPERATOR_EMAIL).select('id').executeTakeFirst()
  if (!user)
    return

  const assignments = await db.selectFrom('user_roles as ur')
    .innerJoin('roles as r', 'r.id', '=', 'ur.role_id')
    .where('ur.user_id', '=', Number(user.id))
    .where('r.guard_name', '=', GUARD)
    .select('r.name')
    .execute()
  if (assignments.length === 1 && assignments[0]?.name === 'demo-operator')
    return

  await seedRoles()
  await syncRoles(Number(user.id), ['demo-operator'], GUARD)
}

/** Populate the added demo persona on an existing deployment once. */
export async function seedNewDemoCourier(): Promise<void> {
  const original = await db.selectFrom('users').where('email', '=', 'courier@tipami.test').select('id').executeTakeFirst()
  const existing = await db.selectFrom('users').where('email', '=', GERMAN_COURIER.email).select('id').executeTakeFirst()
  const market = await db.selectFrom('markets').where('slug', '=', GERMAN_VEHICLE.market).select('id').executeTakeFirst()

  if (!original || existing || !market)
    return

  await seedRoles()
  await seedCourier(GERMAN_VEHICLE, Number(market.id))
  await seedAccountUser(GERMAN_COURIER)
  await offerReadyDeliveries()
}

/** Backfill added business-linked demo personas (e.g. home kitchen, kitchen board) on existing deployments without touching existing users. */
export async function reconcileMissingDemoAccounts(): Promise<void> {
  let rolesSeeded = false

  for (const account of ACCOUNTS) {
    if (!account.team && !account.memberOf)
      continue

    const existing = await db.selectFrom('users').where('email', '=', account.email).select('id').executeTakeFirst()
    if (existing)
      continue

    const slugs = account.team?.businesses ?? account.memberOf ?? []
    const partners = await db.selectFrom('businesses')
      .where('slug', 'in', slugs)
      .where('is_partner', '=', 1)
      .where('deleted_at', 'is', null)
      .select(['id', 'slug', 'team_id'])
      .execute() as Array<{ id: number, slug: string, team_id: number | null }>

    if (partners.length === 0)
      continue

    if (!rolesSeeded) {
      await seedRoles()
      rolesSeeded = true
    }

    const { id: userId } = await seedAccountUser(account)

    for (const partner of partners) {
      let teamId = partner.team_id ? Number(partner.team_id) : 0

      if (!teamId && account.team) {
        const team = await ensureTeam(account.team.name, account.team.description)
        if (team) {
          teamId = team.id
          await db.updateTable('businesses')
            .set({ team_id: teamId } as never)
            .where('id', '=', Number(partner.id))
            .execute()
        }
      }

      if (teamId)
        await addTeamMember(teamId, userId, account.team ? 'owner' : 'member')
    }
  }
}

export async function reconcileDemoCourierVehicles(): Promise<void> {
  for (const courier of DEMO_COURIERS) {
    await db.updateTable('couriers').set({ vehicle_type: courier.vehicleType })
      .where('vehicle_type', 'is', null)
      .where('license', '=', DEMO_COURIER_LICENSE)
      .where('phone', '=', DEMO_COURIER_PHONE)
      .where('name', '=', courier.name)
      .where('vehicle_number', '=', courier.vehicle)
      .execute()

    // Couriers seeded before buyers were shown what to look for. One a courier
    // has written themselves is theirs and is left alone.
    await db.unsafe(`
      UPDATE couriers SET vehicle_model = ?
      WHERE (vehicle_model IS NULL OR vehicle_model = '')
        AND license = ? AND phone = ? AND name = ? AND vehicle_number = ?
    `, [courier.model, DEMO_COURIER_LICENSE, DEMO_COURIER_PHONE, courier.name, courier.vehicle]).execute()
  }
}
