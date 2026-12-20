import { createBqbRbacStore, createPermission, createRole, findPermission, findRole, givePermissionToRole, register, setRbacStore, syncRoles } from '@stacksjs/auth'
import { db } from '@stacksjs/database'
import { syncTeamMemberCount } from '@stacksjs/defaults/app/Actions/Dashboard/Teams/team-member-count'
import { ALL_BUSINESSES } from '../../../database/data/businesses'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../Actions/Account/surfaces'
import { customerForBuyer } from '../../Actions/Visitor/identity'
import type { Role } from '../../Permissions'
import { GUARD, PERMISSION_DESCRIPTIONS, PERMISSIONS, permissions, ROLE_DESCRIPTIONS, ROLES } from '../../Permissions'

export interface DemoAccount {
  email: string
  name: string
  role: Role
  /** The team they own, and the businesses it operates. */
  team?: { name: string, description: string, businesses: string[] }
  /** Business slugs whose existing team this account joins as a staff member. */
  memberOf?: string[]
  /** The seeded courier this person is, by name. */
  courier?: string
}

export const GERMAN_COURIER = {
  email: 'courier-de@tipami.test',
  name: 'Mara Stein',
  role: 'courier',
  courier: 'Mara Stein',
} as const satisfies DemoAccount

/**
 * The demo's accounts, and what each of them is.
 *
 * The operator screens used to be open to anybody who knew a slug, with a
 * comment saying so: "there are no merchant accounts here, and gating it would
 * mean inventing a login for a business that does not exist." These are that
 * login. Every one is fictional, on a `.test` domain that cannot receive mail,
 * and they share one password because the point is to be able to look.
 *
 * A business belongs to a team and a person belongs to that team, which is the
 * framework's own tenancy shape and the reason `businesses.team_id` was
 * already in the schema. The role says what kind of verbs somebody has; the
 * team says whose menu it is. Both are checked, always, in
 * `app/Actions/Account/access.ts`.
 */
export const ACCOUNTS: DemoAccount[] = [
  {
    email: DEMO_OPERATOR_EMAIL,
    name: 'Nadia Osei',
    role: 'demo-operator',
  },
  {
    email: 'nonna@tipami.test',
    name: 'Pia Marchetti',
    role: 'merchant',
    team: {
      name: 'Nonna Pia',
      description: 'One room on Broadway, twelve pastas.',
      businesses: ['nonna-pia'],
    },
  },
  {
    /*
     * Two restaurants under one account, on purpose: it is the case that
     * breaks an operator screen which assumes a person has exactly one
     * business, and the only way to see whether the switcher works.
     */
    email: 'tworooms@tipami.test',
    name: 'Dora Ellis',
    role: 'merchant',
    team: {
      name: 'Two Rooms',
      description: 'A Oaxacan kitchen on Main and a raw bar on Broadway.',
      businesses: ['marisol-cocina', 'the-salted-anchor'],
    },
  },
  {
    /* A German operator, so the German pages have somebody to be run by. */
    email: 'laterne@tipami.test',
    name: 'Sabine Wirtz',
    role: 'merchant',
    team: {
      name: 'Zur Schwebenden Laterne',
      description: 'Bergische Küche am Luisenviertel.',
      businesses: ['zur-schwebenden-laterne'],
    },
  },
  {
    /* A home kitchen owner, so the home kitchen operator tools have a real demo account. */
    email: 'amma@tipami.test',
    name: 'Priya Sundaram',
    role: 'merchant',
    team: {
      name: "Amma's Table",
      description: 'South Indian home kitchen in Mar Vista, cooking Thursday through Saturday.',
      businesses: ['ammas-table'],
    },
  },
  {
    email: 'cardoon@tipami.test',
    name: 'Iris Calloway',
    role: 'farmer',
    team: {
      name: 'Cardoon Farm',
      description: 'Twelve acres in Moorpark, and the boxes that come off them.',
      businesses: ['cardoon-farm'],
    },
  },
  {
    email: 'berkelaue@tipami.test',
    name: 'Jost Wiggering',
    role: 'farmer',
    team: {
      name: 'Hofladen Berkelaue',
      description: 'Vierzehn Hektar an der Berkel.',
      businesses: ['hofladen-berkelaue'],
    },
  },
  {
    /* A dedicated kitchen-board staff account, exercising the kitchen role (orders board only). */
    email: 'kitchen@tipami.test',
    name: 'Luca Ferretti',
    role: 'kitchen',
    memberOf: ['nonna-pia'],
  },
  {
    email: 'courier@tipami.test',
    name: 'Rosa Delgado',
    role: 'courier',
    courier: 'Rosa Delgado',
  },
  GERMAN_COURIER,
  {
    email: 'customer@tipami.test',
    name: 'Alex Rivera',
    role: 'customer',
  },
]

/**
 * Roles, the permissions they carry, and the people who hold them.
 *
 * The grants are written in `app/Permissions.ts` and projected into
 * `role_permissions` here rather than being authored in the table: source is
 * where a change to what a merchant may do belongs, and a projection means
 * anything reading the database sees the same answer as the code does.
 */
export async function seedRoles(): Promise<void> {
  setRbacStore(createBqbRbacStore())

  /*
   * Look before inserting. `migrate:fresh` leaves the RBAC tables alone -
   * they belong to the framework's auth set, not the model corpus - so on
   * every deploy after the first these rows already exist. Inserting anyway
   * and swallowing the throw kept the seed working, but the query builder
   * logs a failed query as an ERROR before the catch ever sees it, which put
   * twenty UNIQUE-constraint errors into every deploy log. A failure here is
   * now a real one and surfaces.
   */
  for (const role of ROLES) {
    if (!await findRole(role, GUARD))
      await createRole(role, GUARD, ROLE_DESCRIPTIONS[role])
  }

  for (const permission of PERMISSIONS) {
    if (!await findPermission(permission, GUARD))
      await createPermission(permission, GUARD, PERMISSION_DESCRIPTIONS[permission])
  }

  for (const role of ROLES)
    for (const permission of permissions.forRole(role))
      await givePermissionToRole(role, permission, GUARD).catch(() => undefined)
}

export async function seedAccounts(businessIds: Record<string, number>): Promise<{ accounts: number, teams: number }> {
  await seedRoles()

  /*
   * Every partner gets a team, whether or not anybody signs in as it.
   *
   * A partner with no team cannot be managed by anyone at all, which is the
   * right answer for a business that has not claimed its listing - but the
   * team is what a future claim would join, so it exists from the start.
   */
  const namedTeams = new Map(ACCOUNTS.flatMap(account => account.team ? account.team.businesses.map(slug => [slug, account.team as NonNullable<DemoAccount['team']>]) : []))
  const teamIdBySlug: Record<string, number> = {}
  let teams = 0

  for (const seed of ALL_BUSINESSES) {
    if (!seed.partner)
      continue

    const named = namedTeams.get(seed.slug)
    const name = named?.name ?? seed.name
    const description = named?.description ?? `The team that operates ${seed.name}.`

    const team = await ensureTeam(name, description)
    if (!team)
      throw new Error(`Could not create the team for ${seed.slug}.`)
    if (team.created)
      teams++

    teamIdBySlug[seed.slug] = team.id

    await db.updateTable('businesses')
      .set({ team_id: team.id } as never)
      .where('id', '=', businessIds[seed.slug] as number)
      .execute()
  }

  let accounts = 0

  for (const account of ACCOUNTS) {
    const { id: userId, created } = await seedAccountUser(account)
    if (created)
      accounts++

    const memberships: Array<{ slug: string, role: 'owner' | 'member' }> = [
      ...(account.team?.businesses ?? []).map(slug => ({ slug, role: 'owner' as const })),
      ...(account.memberOf ?? []).map(slug => ({ slug, role: 'member' as const })),
    ]

    for (const { slug, role } of memberships) {
      const teamId = teamIdBySlug[slug]

      if (teamId)
        await addTeamMember(teamId, userId, role)
    }

    // Guest orders belong to their visitor until that browser signs in.
    if (account.role === 'customer' && !await customerForBuyer(undefined, userId, account.name))
      throw new Error('Could not create the demo buyer profile.')
  }

  return { accounts, teams }
}

export async function seedAccountUser(account: DemoAccount): Promise<{ id: number, created: boolean }> {
  const existing = await db.selectFrom('users').where('email', '=', account.email).select('id').executeTakeFirst()
  if (!existing)
    await register({ name: account.name, email: account.email, password: DEMO_PASSWORD } as never)

  const user = await db.selectFrom('users').where('email', '=', account.email).select('id').executeTakeFirstOrThrow()
  await syncRoles(Number(user.id), [account.role], GUARD)

  if (account.courier) {
    await db.updateTable('couriers')
      .set({ user_id: Number(user.id) })
      .where('name', '=', account.courier)
      .execute()
  }

  return { id: Number(user.id), created: !existing }
}

/** The team called `name`, created with `description` when it does not exist yet. */
export async function ensureTeam(name: string, description: string): Promise<{ id: number, created: boolean } | undefined> {
  const existing = await db.selectFrom('teams').where('name', '=', name).select(['id']).executeTakeFirst() as { id: number } | undefined
  if (existing)
    return { id: Number(existing.id), created: false }

  await db.insertInto('teams').values({
    uuid: crypto.randomUUID(),
    name,
    description,
    member_count: 0,
    status: 'active',
  } as never).executeTakeFirst()

  const team = await db.selectFrom('teams').where('name', '=', name).select(['id']).executeTakeFirst() as { id: number } | undefined
  return team ? { id: Number(team.id), created: true } : undefined
}

/** Add a person to a team once, keeping the team's member count in step. */
export async function addTeamMember(teamId: number, userId: number, role: 'owner' | 'member'): Promise<void> {
  const member = await db.selectFrom('team_members')
    .where('team_id', '=', teamId)
    .where('user_id', '=', userId)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (member)
    return

  await db.insertInto('team_members').values({
    uuid: crypto.randomUUID(),
    team_id: teamId,
    user_id: userId,
    role,
    status: 'active',
  } as never).executeTakeFirst()

  await syncTeamMemberCount(teamId)
}
