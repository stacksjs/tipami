import { describe, expect, test } from 'bun:test'
import { validateActionPayload } from '@stacksjs/router/action-validation'
import { defineValidator, schema } from '@stacksjs/validation'

describe('core custom validators (NormalizedEmail, PositiveIntId, TrimmedText)', () => {
  test('NormalizedEmail trims and lowercases valid addresses and rejects invalid ones', async () => {
    const ok = await validateActionPayload(
      { email: '  Ada.Lovelace@Example.COM  ' },
      { email: 'email' },
    )
    expect(ok.valid).toBe(true)
    expect(ok.validated.email).toBe('ada.lovelace@example.com')

    const bad = await validateActionPayload(
      { email: 'not-an-email' },
      { email: 'email' },
    )
    expect(bad.valid).toBe(false)
    expect(bad.errors.email?.length).toBeGreaterThan(0)

    const missing = await validateActionPayload(
      {},
      { email: 'email' },
    )
    expect(missing.valid).toBe(false)
  })

  test('NormalizedEmail skips omitted optional PATCH fields but validates supplied values', async () => {
    const rules = {
      email: { rule: schema.string(), validator: 'email' as const },
    }

    const omitted = await validateActionPayload({}, rules)
    expect(omitted.valid).toBe(true)
    expect(omitted.validated.email).toBeUndefined()

    const suppliedValid = await validateActionPayload({ email: '  Chef@NonnaPia.org ' }, rules)
    expect(suppliedValid.valid).toBe(true)
    expect(suppliedValid.validated.email).toBe('chef@nonnapia.org')

    const suppliedInvalid = await validateActionPayload({ email: 'bad' }, rules)
    expect(suppliedInvalid.valid).toBe(false)
  })

  test('PositiveIntId accepts safe positive integers and rejects floats, zero, negatives, and unsafe integers', async () => {
    const ok = await validateActionPayload({ id: 42 }, { id: 'positive-id' })
    expect(ok.valid).toBe(true)
    expect(ok.validated.id).toBe(42)

    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '42']) {
      const res = await validateActionPayload({ id: invalid }, { id: 'positive-id' })
      expect(res.valid).toBe(false)
    }

    const optionalOmitted = await validateActionPayload(
      {},
      { id: { rule: schema.number().integer().positive(), validator: 'positive-id' } },
    )
    expect(optionalOmitted.valid).toBe(true)
  })

  test('TrimmedText trims whitespace, enforces character bounds, and respects optional PATCH omission', async () => {
    const ok = await validateActionPayload(
      { title: '   Best Late-Night Tacos   ' },
      { title: 'trimmed-text:3,40' },
    )
    expect(ok.valid).toBe(true)
    expect(ok.validated.title).toBe('Best Late-Night Tacos')

    const tooShort = await validateActionPayload(
      { title: '  ab  ' },
      { title: 'trimmed-text:3,40' },
    )
    expect(tooShort.valid).toBe(false)

    const tooLong = await validateActionPayload(
      { title: 'a'.repeat(41) },
      { title: 'trimmed-text:3,40' },
    )
    expect(tooLong.valid).toBe(false)

    const patchRules = {
      bio: { rule: schema.string(), validator: 'trimmed-text:0,280' as const },
    }
    const omitted = await validateActionPayload({}, patchRules)
    expect(omitted.valid).toBe(true)
    expect(omitted.validated.bio).toBeUndefined()

    const supplied = await validateActionPayload({ bio: '  Neighborhood pasta maker  ' }, patchRules)
    expect(supplied.valid).toBe(true)
    expect(supplied.validated.bio).toBe('Neighborhood pasta maker')
  })

  test('uncaught errors thrown inside custom validators propagate instead of turning into 422 validation failures', async () => {
    const failingValidator = defineValidator({
      name: 'ExplodingCheck',
      rule: schema => schema.string().required(),
      async validate() {
        throw new Error('database connection lost')
      },
    })

    await expect(
      validateActionPayload({ code: 'abc' }, { code: failingValidator }),
    ).rejects.toThrow('database connection lost')
  })

  test('BusinessType normalizes case and rejects unknown categories while honoring optional PATCH omission', async () => {
    const ok = await validateActionPayload({ type: '  Home_Kitchen ' }, { type: 'business-type' })
    expect(ok.valid).toBe(true)
    expect(ok.validated.type).toBe('home_kitchen')

    const bad = await validateActionPayload({ type: 'spaceship' }, { type: 'business-type' })
    expect(bad.valid).toBe(false)

    const omitted = await validateActionPayload(
      {},
      { type: { rule: schema.string(), validator: 'business-type' } },
    )
    expect(omitted.valid).toBe(true)
  })

  test('WebsiteUrl prepends https:// when omitted, rejects invalid hosts/schemes, and skips omitted PATCH fields', async () => {
    const bare = await validateActionPayload({ website: '  nonnapia.example.org/menu  ' }, { website: 'website-url' })
    expect(bare.valid).toBe(true)
    expect(bare.validated.website).toBe('https://nonnapia.example.org/menu')

    const badScheme = await validateActionPayload({ website: 'javascript:alert(1)' }, { website: 'website-url' })
    expect(badScheme.valid).toBe(false)

    const noDot = await validateActionPayload({ website: 'http://localhost' }, { website: 'website-url' })
    expect(noDot.valid).toBe(false)

    const omitted = await validateActionPayload(
      {},
      { website: { rule: schema.string(), validator: 'website-url' } },
    )
    expect(omitted.valid).toBe(true)
  })

  test('PartySize and StarRating round numeric inputs, enforce ranges, and skip omitted PATCH fields', async () => {
    const partyOk = await validateActionPayload({ partySize: 4.4 }, { partySize: 'party-size' })
    expect(partyOk.valid).toBe(true)
    expect(partyOk.validated.partySize).toBe(4)

    expect((await validateActionPayload({ partySize: 0 }, { partySize: 'party-size' })).valid).toBe(false)
    expect((await validateActionPayload({ partySize: 21 }, { partySize: 'party-size' })).valid).toBe(false)
    expect((await validateActionPayload({}, { partySize: { rule: schema.number(), validator: 'party-size' } })).valid).toBe(true)

    const ratingOk = await validateActionPayload({ rating: 4.6 }, { rating: 'star-rating' })
    expect(ratingOk.valid).toBe(true)
    expect(ratingOk.validated.rating).toBe(5)

    expect((await validateActionPayload({ rating: 0 }, { rating: 'star-rating' })).valid).toBe(false)
    expect((await validateActionPayload({ rating: 6 }, { rating: 'star-rating' })).valid).toBe(false)
    expect((await validateActionPayload({}, { rating: { rule: schema.number(), validator: 'star-rating' } })).valid).toBe(true)
  })

  test('WaitlistStatus and ReservationStatus trim/lowercase valid transitions and reject invalid values', async () => {
    const waitOk = await validateActionPayload({ status: '  Notified ' }, { status: 'waitlist-status' })
    expect(waitOk.valid).toBe(true)
    expect(waitOk.validated.status).toBe('notified')
    expect((await validateActionPayload({ status: 'waiting' }, { status: 'waitlist-status' })).valid).toBe(false)
    expect((await validateActionPayload({}, { status: { rule: schema.string(), validator: 'waitlist-status' } })).valid).toBe(true)

    const resOk = await validateActionPayload({ status: '  Seated ' }, { status: 'reservation-status' })
    expect(resOk.valid).toBe(true)
    expect(resOk.validated.status).toBe('seated')
    expect((await validateActionPayload({ status: 'confirmed' }, { status: 'reservation-status' })).valid).toBe(false)
    expect((await validateActionPayload({}, { status: { rule: schema.string(), validator: 'reservation-status' } })).valid).toBe(true)
  })

  test('ordered validator list runs sync rules before async built-in Exists check', async () => {
    // Non-positive ID fails PositiveIntId before touching the database.
    const invalidId = await validateActionPayload(
      { userId: -5 },
      { userId: ['positive-id', 'exists:users,id'] },
    )
    expect(invalidId.valid).toBe(false)
    expect(invalidId.errors.userId?.length).toBeGreaterThan(0)
  })

  test('Stacks 0.76.16 built-in MinorUnits, CurrencyCode, and Uuid validators enforce integer cents, ISO currency, and UUIDs', async () => {
    const centsOk = await validateActionPayload({ amountCents: 1995 }, { amountCents: 'minor-units:positive' })
    expect(centsOk.valid).toBe(true)
    expect(centsOk.validated.amountCents).toBe(1995)

    expect((await validateActionPayload({ amountCents: 0 }, { amountCents: 'minor-units:positive' })).valid).toBe(false)
    expect((await validateActionPayload({ amountCents: 12.5 }, { amountCents: 'minor-units:positive' })).valid).toBe(false)

    const currencyOk = await validateActionPayload({ currency: ' eur ' }, { currency: 'currency-code:USD,EUR' })
    expect(currencyOk.valid).toBe(true)
    expect(currencyOk.validated.currency).toBe('EUR')
    expect((await validateActionPayload({ currency: 'JPY' }, { currency: 'currency-code:USD,EUR' })).valid).toBe(false)

    const uuidOk = await validateActionPayload({ id: '550E8400-E29B-41D4-A716-446655440000' }, { id: 'uuid' })
    expect(uuidOk.valid).toBe(true)
    expect(uuidOk.validated.id).toBe('550e8400-e29b-41d4-a716-446655440000')
    expect((await validateActionPayload({ id: 'not-a-uuid' }, { id: 'uuid' })).valid).toBe(false)
  })

  test('CsaCadence and CsaAction validate and normalize CSA schedules and actions', async () => {
    const cadenceOk = await validateActionPayload({ cadence: '  BiWeekly  ' }, { cadence: 'csa-cadence' })
    expect(cadenceOk.valid).toBe(true)
    expect(cadenceOk.validated.cadence).toBe('biweekly')

    expect((await validateActionPayload({ cadence: 'daily' }, { cadence: 'csa-cadence' })).valid).toBe(false)
    expect((await validateActionPayload({}, { cadence: { rule: schema.string(), validator: 'csa-cadence' } })).valid).toBe(true)

    const actionOk = await validateActionPayload({ action: ' Pause ' }, { action: 'csa-action' })
    expect(actionOk.valid).toBe(true)
    expect(actionOk.validated.action).toBe('pause')
    expect((await validateActionPayload({ action: 'delete' }, { action: 'csa-action' })).valid).toBe(false)
    expect((await validateActionPayload({}, { action: { rule: schema.string(), validator: 'csa-action' } })).valid).toBe(true)
  })

  test('CourierVehicleType and PushDeviceToken validate courier vehicles and native push tokens', async () => {
    const bikeOk = await validateActionPayload({ vehicleType: 'bicycle' }, { vehicleType: 'courier-vehicle-type' })
    expect(bikeOk.valid).toBe(true)
    expect(bikeOk.validated.vehicleType).toBe('bicycle')

    expect((await validateActionPayload({ vehicleType: 'scooter' }, { vehicleType: 'courier-vehicle-type' })).valid).toBe(false)
    expect((await validateActionPayload({}, { vehicleType: { rule: schema.string(), validator: 'courier-vehicle-type' } })).valid).toBe(true)

    const tokenOk = await validateActionPayload({ token: 'fcm_token_0123456789:abcdef' }, { token: 'push-device-token' })
    expect(tokenOk.valid).toBe(true)
    expect((await validateActionPayload({ token: 'short' }, { token: 'push-device-token' })).valid).toBe(false)
    expect((await validateActionPayload({ token: 'bad token with spaces 12345' }, { token: 'push-device-token' })).valid).toBe(false)
    expect((await validateActionPayload({}, { token: { rule: schema.string(), validator: 'push-device-token' } })).valid).toBe(true)
  })

  test('GroupOrderStatus, StopAction, and PromoCode validate group, delivery, and promo inputs', async () => {
    const groupOk = await validateActionPayload({ status: 'locked' }, { status: 'group-order-status' })
    expect(groupOk.valid).toBe(true)
    expect(groupOk.validated.status).toBe('locked')
    expect((await validateActionPayload({ status: 'archived' }, { status: 'group-order-status' })).valid).toBe(false)
    expect((await validateActionPayload({}, { status: { rule: schema.string(), validator: 'group-order-status' } })).valid).toBe(true)

    const stopOk = await validateActionPayload({ action: 'complete' }, { action: 'stop-action' })
    expect(stopOk.valid).toBe(true)
    expect(stopOk.validated.action).toBe('complete')
    expect((await validateActionPayload({ action: 'skip' }, { action: 'stop-action' })).valid).toBe(false)
    expect((await validateActionPayload({}, { action: { rule: schema.string(), validator: 'stop-action' } })).valid).toBe(true)

    const promoOk = await validateActionPayload({ code: '  welcome10  ' }, { code: 'promo-code' })
    expect(promoOk.valid).toBe(true)
    expect(promoOk.validated.code).toBe('WELCOME10')
    expect((await validateActionPayload({ code: 'ab' }, { code: 'promo-code' })).valid).toBe(false)
    expect((await validateActionPayload({}, { code: { rule: schema.string(), validator: 'promo-code' } })).valid).toBe(true)
  })

  test('ListingAction, ReviewFlagDecision, and ReviewHoldDecision validate operator decisions', async () => {
    expect((await validateActionPayload({ action: 'hide' }, { action: 'listing-action' })).valid).toBe(true)
    expect((await validateActionPayload({ action: 'delete' }, { action: 'listing-action' })).valid).toBe(false)
    expect((await validateActionPayload({}, { action: { rule: schema.string(), validator: 'listing-action' } })).valid).toBe(true)

    expect((await validateActionPayload({ decision: 'hide_review' }, { decision: 'review-flag-decision' })).valid).toBe(true)
    expect((await validateActionPayload({ decision: 'approve' }, { decision: 'review-flag-decision' })).valid).toBe(false)
    expect((await validateActionPayload({}, { decision: { rule: schema.string(), validator: 'review-flag-decision' } })).valid).toBe(true)

    expect((await validateActionPayload({ decision: 'publish' }, { decision: 'review-hold-decision' })).valid).toBe(true)
    expect((await validateActionPayload({ decision: 'dismiss' }, { decision: 'review-hold-decision' })).valid).toBe(false)
    expect((await validateActionPayload({}, { decision: { rule: schema.string(), validator: 'review-hold-decision' } })).valid).toBe(true)
  })

  test('OrderIssueCategory, OrderIssueDecision, and RefundSettler validate support and refund flows', async () => {
    expect((await validateActionPayload({ category: 'missing_item' }, { category: 'order-issue-category' })).valid).toBe(true)
    expect((await validateActionPayload({ category: 'other' }, { category: 'order-issue-category' })).valid).toBe(false)
    expect((await validateActionPayload({}, { category: { rule: schema.string(), validator: 'order-issue-category' } })).valid).toBe(true)

    expect((await validateActionPayload({ decision: 'approve_refund' }, { decision: 'order-issue-decision' })).valid).toBe(true)
    expect((await validateActionPayload({ decision: 'pending' }, { decision: 'order-issue-decision' })).valid).toBe(false)
    expect((await validateActionPayload({}, { decision: { rule: schema.string(), validator: 'order-issue-decision' } })).valid).toBe(true)

    expect((await validateActionPayload({ by: 'restaurant' }, { by: 'refund-settler' })).valid).toBe(true)
    expect((await validateActionPayload({ by: 'courier' }, { by: 'refund-settler' })).valid).toBe(false)
    expect((await validateActionPayload({}, { by: { rule: schema.string(), validator: 'refund-settler' } })).valid).toBe(true)
  })

  test('DineSplitMode, MediaKind, SurplusPickupOperation, and DineShareCloseMode validate remaining endpoints', async () => {
    expect((await validateActionPayload({ mode: 'by_item' }, { mode: 'dine-split-mode' })).valid).toBe(true)
    expect((await validateActionPayload({ mode: 'custom' }, { mode: 'dine-split-mode' })).valid).toBe(false)
    expect((await validateActionPayload({}, { mode: { rule: schema.string(), validator: 'dine-split-mode' } })).valid).toBe(true)

    expect((await validateActionPayload({ kind: 'businesses' }, { kind: 'media-kind' })).valid).toBe(true)
    expect((await validateActionPayload({ kind: 'avatars' }, { kind: 'media-kind' })).valid).toBe(false)
    expect((await validateActionPayload({}, { kind: { rule: schema.string(), validator: 'media-kind' } })).valid).toBe(true)

    expect((await validateActionPayload({ operation: 'collect' }, { operation: 'surplus-pickup-operation' })).valid).toBe(true)
    expect((await validateActionPayload({ operation: 'cancel' }, { operation: 'surplus-pickup-operation' })).valid).toBe(false)
    expect((await validateActionPayload({}, { operation: { rule: schema.string(), validator: 'surplus-pickup-operation' } })).valid).toBe(true)

    expect((await validateActionPayload({ how: 'written_off' }, { how: 'dine-share-close-mode' })).valid).toBe(true)
    expect((await validateActionPayload({ how: 'refunded' }, { how: 'dine-share-close-mode' })).valid).toBe(false)
    expect((await validateActionPayload({}, { how: { rule: schema.string(), validator: 'dine-share-close-mode' } })).valid).toBe(true)
  })
})
