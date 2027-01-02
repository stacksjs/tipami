import { db } from '@stacksjs/database'
import { nextPackingDay } from '../../Actions/Csa/membership'
import { reviewerId } from './reviews'

/**
 * The farms' shares.
 *
 * A CSA promises a size and a cadence and deliberately does not promise
 * contents: in March the grower does not know what will be ready in July. The
 * descriptions say so, because a member who expects a fixed list is a member
 * who complains in a bad year, which is the season a farm most needs them.
 */
export async function seedCsaPlans(businessIds: Record<string, number>): Promise<number> {
  const plans = [
    {
      slug: 'cardoon-farm',
      name: 'Small Share',
      description: 'Six or seven kinds of vegetable, whatever is ready. Some weeks that means three kinds of squash.',
      priceCents: 2800,
      cadence: 'weekly',
      feeds: 'One or two people',
      dayOfWeek: 3,
      offersDelivery: true,
    },
    {
      slug: 'cardoon-farm',
      name: 'Family Share',
      description: 'Ten to twelve kinds. Feeds four, or two who cook a lot and waste nothing.',
      priceCents: 4600,
      cadence: 'weekly',
      feeds: 'Four people',
      dayOfWeek: 3,
      offersDelivery: true,
    },
    {
      slug: 'cardoon-farm',
      name: 'Every Other Week',
      description: 'The family share, fortnightly. For people who travel, or who still have chard.',
      priceCents: 4600,
      cadence: 'biweekly',
      feeds: 'Four people',
      dayOfWeek: 3,
      offersDelivery: false,
    },
    {
      slug: 'hofladen-berkelaue',
      name: 'Kleine Kiste',
      description: 'Sechs, sieben Sorten Gemüse, je nachdem was reif ist. Manche Wochen sind das drei Sorten Kohl.',
      priceCents: 2400,
      cadence: 'weekly',
      feeds: 'Ein bis zwei Personen',
      dayOfWeek: 5,
      offersDelivery: true,
    },
    {
      slug: 'hofladen-berkelaue',
      name: 'Familienkiste',
      description: 'Zehn bis zwölf Sorten. Für vier, oder für zwei, die viel kochen und nichts wegwerfen.',
      priceCents: 3900,
      cadence: 'weekly',
      feeds: 'Vier Personen',
      dayOfWeek: 5,
      offersDelivery: true,
    },
    {
      slug: 'two-crows-orchard',
      name: 'Fruit Share',
      description: 'Ten pounds of stone fruit in summer, citrus in winter, and a fortnight in spring when there is neither.',
      priceCents: 3400,
      cadence: 'weekly',
      feeds: 'A household that eats fruit',
      dayOfWeek: 6,
      offersDelivery: false,
    },
    {
      slug: 'two-crows-orchard',
      name: 'Monthly Box',
      description: 'One large box a month, picked the morning it goes out. Ojai is an hour away and it shows.',
      priceCents: 5200,
      cadence: 'monthly',
      feeds: 'Two people, or one who preserves',
      dayOfWeek: 6,
      offersDelivery: true,
    },
    {
      slug: 'boerderij-waterland',
      name: 'Kleine Oogstkist',
      description: 'Zes tot zeven soorten verse groente uit Waterland, geoogst op de ochtend van uitgifte.',
      priceCents: 2500,
      cadence: 'weekly',
      feeds: 'Een tot twee personen',
      dayOfWeek: 4,
      offersDelivery: true,
    },
    {
      slug: 'boerderij-waterland',
      name: 'Gezinskist',
      description: 'Tien tot twaalf soorten seizoensgroente en kruiden. Ruim genoeg voor vier personen.',
      priceCents: 4000,
      cadence: 'weekly',
      feeds: 'Vier personen',
      dayOfWeek: 4,
      offersDelivery: true,
    },
  ]

  let count = 0

  for (const plan of plans) {
    const businessId = businessIds[plan.slug]

    if (!businessId)
      continue

    const existing = await db.selectFrom('csa_plans')
      .where('business_id', '=', businessId)
      .where('name', '=', plan.name)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    if (existing)
      continue

    await db.insertInto('csa_plans').values({
      uuid: crypto.randomUUID(),
      business_id: businessId,
      name: plan.name,
      description: plan.description,
      price_cents: plan.priceCents,
      cadence: plan.cadence,
      feeds: plan.feeds,
      day_of_week: plan.dayOfWeek,
      offers_delivery: plan.offersDelivery ? 1 : 0,
      is_active: 1,
    } as never).executeTakeFirst()

    count += 1
  }

  return count
}

/**
 * Who has taken a share.
 *
 * A farm's screen is about its members, and a farm with none is a screen that
 * demonstrates nothing - which is what this was until the accounts made the
 * farm side reachable. One of them is paused, because a paused share is the
 * whole reason "members" and "boxes to pack" are two different numbers.
 *
 * The people are invented, on the same reserved `.invalid` domain the seeded
 * reviewers use, so the operations page's "no real contact details" guard
 * still passes over them.
 */
export async function seedCsaMembers(): Promise<number> {
  const members = [
    { plan: 'Small Share', name: 'Devi Raman', fulfilment: 'delivery', status: 'active', delivered: 9 },
    { plan: 'Small Share', name: 'Tomas Lindgren', fulfilment: 'pickup', status: 'active', delivered: 4 },
    { plan: 'Family Share', name: 'Grace Abara', fulfilment: 'delivery', status: 'active', delivered: 14 },
    { plan: 'Family Share', name: 'Ruth Okonkwo', fulfilment: 'pickup', status: 'paused', delivered: 11, pausedUntil: '2026-09-21' },
    { plan: 'Every Other Week', name: 'Malik Haddad', fulfilment: 'pickup', status: 'active', delivered: 6 },
    { plan: 'Fruit Share', name: 'Nell Bright', fulfilment: 'pickup', status: 'active', delivered: 7 },
    { plan: 'Kleine Kiste', name: 'Annika Vosskuhl', fulfilment: 'delivery', status: 'active', delivered: 8 },
    { plan: 'Familienkiste', name: 'Henning Terbrack', fulfilment: 'pickup', status: 'active', delivered: 12 },
    { plan: 'Familienkiste', name: 'Marlies Determann', fulfilment: 'delivery', status: 'paused', delivered: 5, pausedUntil: '2026-09-14' },
  ]

  let count = 0

  for (const member of members) {
    const plan = await db.selectFrom('csa_plans')
      .where('name', '=', member.plan)
      .select(['id', 'day_of_week'])
      .executeTakeFirst() as { id: number, day_of_week: number } | undefined

    if (!plan)
      continue

    const customerId = await reviewerId(member.name)

    if (!customerId)
      continue

    const existing = await db.selectFrom('csa_subscriptions')
      .where('csa_plan_id', '=', Number(plan.id))
      .where('customer_id', '=', customerId)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    if (existing)
      continue

    await db.insertInto('csa_subscriptions').values({
      uuid: crypto.randomUUID(),
      csa_plan_id: Number(plan.id),
      customer_id: customerId,
      status: member.status,
      fulfilment: member.fulfilment,
      delivery_address: member.fulfilment === 'delivery' ? 'On file with the farm' : '',
      // The real next packing day for the plan's own day of the week, so the
      // dates on the screen are dates a person would actually be handed a box.
      next_box_at: nextPackingDay(Number(plan.day_of_week ?? 3)),
      paused_until: member.pausedUntil ?? '',
      boxes_delivered: member.delivered,
      note: '',
    } as never).executeTakeFirst()

    count += 1
  }

  return count
}
