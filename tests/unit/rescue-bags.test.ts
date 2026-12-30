import { describe, expect, test, setSystemTime } from 'bun:test'
import { getMarketplaceConfig, saveMarketplaceConfigOverride, invalidateMarketplaceConfigCache } from '../../app/Actions/Config/marketplace'
import { searchBusinesses } from '../../app/Actions/Business/search'
import { activeSurplusBags, availableSurplusBusinessIds, businessSurplusReservations, createSurplusBag, reserveSurplusBag } from '../../app/Actions/Business/surplus'
import { syncRecurringSurplusBags } from '../../app/Actions/Business/surplus-schedule'
import { refreshDatabase } from '../support/database'
import { seedKitchens } from '../support/fixtures'

/** Rescue bags: recurring and one-time stock, reservations, deadlines and the search that finds them. */

const database = refreshDatabase()

describe('rescue bags', () => {
  test('recurring rescue bags publish stock once per merchant-local pickup date', async () => {
    const world = await seedKitchens(database)
    database.connection().query('UPDATE markets SET timezone = ? WHERE slug = ?').run('America/Los_Angeles', world.marketSlug)
    const [bagId] = database.seed('surplus_bags', [{
      uuid: crypto.randomUUID(), business_id: world.bakeryId, title: 'Daily Bread Bag',
      original_price_cents: 1200, rescue_price_cents: 450, quantity_total: 2, quantity_remaining: 0,
      pickup_start: '17:00', pickup_end: '21:00', is_active: 1, is_recurring: 1,
      recurring_days: '[4,5]', created_at: '2026-12-03 20:00:00', updated_at: '2026-12-03 23:55:00',
    }])
    const stock = () => database.connection().query('SELECT quantity_remaining, is_active FROM surplus_bags WHERE id = ?').get(bagId)

    // Midnight UTC still falls on Thursday at this kitchen.
    expect(await syncRecurringSurplusBags(new Date('2026-12-04T01:00:00Z'))).toEqual({ republished: 0, expired: 0 })
    expect(stock()).toEqual({ quantity_remaining: 0, is_active: 1 })

    const buyer = { visitorToken: null, userId: world.userId }
    const friday = new Date('2026-12-04T17:00:00Z')
    expect(await activeSurplusBags({ market: world.marketSlug, includeSoldOut: true }, friday)).toEqual([])
    expect(await reserveSurplusBag(bagId, buyer, 1, undefined, friday)).toMatchObject({ ok: false, status: 409 })

    // The previous evening's expiry job was missed. Friday still gets fresh stock.
    const results = await Promise.all([syncRecurringSurplusBags(friday), syncRecurringSurplusBags(friday)])
    expect(results.reduce((total, result) => total + result.republished, 0)).toBe(1)
    expect(stock()).toEqual({ quantity_remaining: 2, is_active: 1 })
    const attempt = crypto.randomUUID()
    const reservation = await reserveSurplusBag(bagId, buyer, 1, attempt, friday)
    expect(reservation).toMatchObject({ ok: true, quantityRemaining: 1, reservation: { pickupDate: '2026-12-04' } })
    expect(await availableSurplusBusinessIds([world.bakeryId], friday, true)).toEqual([world.bakeryId])

    // The exact pickup deadline also closes ordering before the next scheduler run.
    const fridayClose = new Date('2026-12-05T05:00:00Z')
    expect(await activeSurplusBags({ market: world.marketSlug }, fridayClose)).toEqual([])
    expect(await availableSurplusBusinessIds([world.bakeryId], fridayClose, true)).toEqual([])
    expect(await reserveSurplusBag(bagId, buyer, 1, undefined, fridayClose)).toMatchObject({ ok: false, status: 409 })

    // Saturday is excluded even when Friday's stock was still active.
    const saturday = new Date('2026-12-05T17:00:00Z')
    expect(await syncRecurringSurplusBags(saturday)).toEqual({ republished: 0, expired: 1 })
    expect(stock()).toEqual({ quantity_remaining: 1, is_active: 0 })
    expect(await reserveSurplusBag(bagId, buyer, 1, attempt, saturday))
      .toMatchObject({ ok: true, replayed: true, reservation: { pickupDate: '2026-12-04' } })

    const mondayBag = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Monday Bakery Bag', originalPriceCents: 1200, rescuePriceCents: 450, quantityTotal: 2,
      pickupStart: '17:00', pickupEnd: '21:00', isRecurring: true, recurringDays: [1],
    }, saturday)
    expect(mondayBag).toMatchObject({ ok: true, bag: { quantityTotal: 2, quantityRemaining: 0 } })
    expect(await activeSurplusBags({ market: world.marketSlug }, saturday)).toEqual([])
    const monday = new Date('2026-12-07T17:00:00Z')
    expect(await syncRecurringSurplusBags(monday)).toEqual({ republished: 1, expired: 0 })
    expect(await activeSurplusBags({ market: world.marketSlug }, monday))
      .toMatchObject([{ title: 'Monday Bakery Bag', quantityRemaining: 2 }])
  })

  test('one-time rescue stock closes at its pickup deadline and cannot reopen the next morning', async () => {
    const world = await seedKitchens(database)
    database.connection().query('UPDATE markets SET timezone = ? WHERE slug = ?').run('America/Los_Angeles', world.marketSlug)
    const [published, legacy] = database.seed('surplus_bags', [
      { title: 'Published Bread Bag', published_on: '2026-12-04' },
      { title: 'Legacy Bread Bag', published_on: null, updated_at: '2026-12-05 17:00:00' },
    ].map(bag => ({
      uuid: crypto.randomUUID(), business_id: world.bakeryId, original_price_cents: 1200, rescue_price_cents: 450,
      quantity_total: 2, quantity_remaining: 2, pickup_start: '17:00', pickup_end: '21:00',
      is_active: 1, created_at: '2026-12-05 01:00:00', ...bag,
    })))
    const open = new Date('2026-12-05T04:59:59Z')
    const close = new Date('2026-12-05T05:00:00Z')
    const nextMorning = new Date('2026-12-05T17:00:00Z')
    const buyer = { visitorToken: null, userId: world.userId }
    const attemptKey = crypto.randomUUID()
    const directoryIds = [world.bakeryId]
    const listing = { market: world.marketSlug }

    expect(await availableSurplusBusinessIds(directoryIds, open, true)).toEqual([world.bakeryId, world.bakeryId])
    expect(await reserveSurplusBag(published, buyer, 1, attemptKey, open))
      .toMatchObject({ ok: true, quantityRemaining: 1, reservation: { pickupDate: '2026-12-04' } })

    for (const time of [close, nextMorning]) {
      expect(await activeSurplusBags(listing, time)).toEqual([])
      expect(await availableSurplusBusinessIds(directoryIds, time, true)).toEqual([])
      expect(await reserveSurplusBag(published, buyer, 1, attemptKey, time))
        .toMatchObject({ ok: true, replayed: true, quantityRemaining: 1, reservation: { pickupDate: '2026-12-04' } })
      expect(await reserveSurplusBag(legacy, buyer, 1, undefined, time)).toMatchObject({ ok: false, status: 409 })
    }
    expect(await businessSurplusReservations('baeckerei-morgenrot'))
      .toMatchObject([{ bagId: published, pickupDate: '2026-12-04' }])
    expect(await createSurplusBag('baeckerei-morgenrot', {
      title: 'Late Bread Bag', originalPriceCents: 1200, rescuePriceCents: 450, quantityTotal: 2,
      pickupStart: '17:00', pickupEnd: '21:00',
    }, close)).toMatchObject({ ok: false, status: 422 })

    const settings = await getMarketplaceConfig()
    try {
      await saveMarketplaceConfigOverride({ surplus: { ...settings.surplus, autoExpirePastWindow: false } })
      expect(await syncRecurringSurplusBags(nextMorning)).toEqual({ republished: 0, expired: 0 })
      expect(await activeSurplusBags(listing, nextMorning)).toHaveLength(2)
      expect(await availableSurplusBusinessIds(directoryIds, nextMorning, false)).toEqual([world.bakeryId, world.bakeryId])
      expect(await reserveSurplusBag(legacy, buyer, 1, undefined, nextMorning)).toMatchObject({ ok: true })
    }
    finally {
      database.connection().query("DELETE FROM marketplace_settings WHERE key = 'marketplace_config'").run()
      invalidateMarketplaceConfigCache()
    }
    expect(await syncRecurringSurplusBags(nextMorning)).toEqual({ republished: 0, expired: 2 })
    expect(await reserveSurplusBag(published, buyer, 1, attemptKey, nextMorning)).toMatchObject({ ok: true, replayed: true })
  })

  test('validates the exact discount and quantity before publishing rescue bags', async () => {
    await seedKitchens(database)
    const now = new Date('2026-12-04T15:00:00Z')
    const draft = {
      title: 'Bakery Bag', originalPriceCents: 1000, rescuePriceCents: 700, quantityTotal: 1,
      pickupStart: '17:00', pickupEnd: '19:00',
    }
    for (const invalid of [{ rescuePriceCents: 704 }, { quantityTotal: 0 }, { quantityTotal: 1.5 }])
      expect(await createSurplusBag('baeckerei-morgenrot', { ...draft, ...invalid }, now)).toMatchObject({ ok: false })
    expect(await createSurplusBag('baeckerei-morgenrot', draft, now)).toMatchObject({ ok: true, bag: { savingsPercent: 30 } })
  })

  test('surplus rescue bags support creation, atomic reservation, decrement, and sold-out rejection', async () => {
    const world = await seedKitchens(database)
    const now = new Date('2026-12-04T15:00:00Z')
    const created = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Abend-Brottüte',
      description: 'Frisches Sauerteigbrot und Gebäck',
      originalPriceCents: 1500,
      rescuePriceCents: 490,
      quantityTotal: 2,
      pickupStart: '17:30',
      pickupEnd: '19:00',
      dietaryTags: ['vegetarian'],
    }, now)
    expect(created.ok).toBe(true)
    if (!created.ok)
      return

    expect(created.bag.savingsPercent).toBeGreaterThanOrEqual(65)
    expect(created.bag.quantityRemaining).toBe(2)

    const listed = await activeSurplusBags({ market: world.marketSlug }, now)
    expect(listed.some(b => b.id === created.bag.id)).toBe(true)

    const first = await reserveSurplusBag(created.bag.id, { visitorToken: 'v1', userId: world.userId }, 2, undefined, now)
    expect(first.ok).toBe(true)
    if (!first.ok)
      return
    expect(first.quantityRemaining).toBe(0)
    expect(first.reservation.pickupCode).toMatch(/^RES-/)

    const soldOut = await reserveSurplusBag(created.bag.id, { visitorToken: 'v1', userId: world.userId }, 1, undefined, now)
    expect(soldOut.ok).toBe(false)
    if (!soldOut.ok)
      expect(soldOut.status).toBe(409)
  })

  test('searchBusinesses batches activeSurplusCount and filters by rescueOnly', async () => {
    setSystemTime(new Date('2026-12-04T15:00:00Z'))
    try {
      await seedKitchens(database)
      const created = await createSurplusBag('baeckerei-morgenrot', {
        title: 'Evening Bread Bag',
        originalPriceCents: 1600,
        rescuePriceCents: 500,
        quantityTotal: 3,
        pickupStart: '18:00',
        pickupEnd: '20:00',
      })
      expect(created.ok).toBe(true)

      const all = await searchBusinesses({ limit: 20 })
      const bakery = all.find(b => b.slug === 'baeckerei-morgenrot')
      const osteria = all.find(b => b.slug === 'osteria-wupper')
      expect(bakery?.activeSurplusCount).toBeGreaterThanOrEqual(1)
      expect(osteria?.activeSurplusCount).toBe(0)

      const rescueOnly = await searchBusinesses({ rescueOnly: true, limit: 20 })
      expect(rescueOnly.map(b => b.slug)).toContain('baeckerei-morgenrot')
      expect(rescueOnly.map(b => b.slug)).not.toContain('osteria-wupper')
    }
    finally {
      setSystemTime()
    }
  })
})
