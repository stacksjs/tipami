import { describe, expect, test } from 'bun:test'
import { routeHarness } from '../support/route-harness'

/*
 * Refusals, as a client reads them.
 *
 * Every refusal carries a stable `code` a client branches on, and a `message`
 * that is a sentence for the person, in their language. A client that matched
 * on English text broke the moment the text was translated; these pin the
 * code and check the sentence follows the request's language.
 */

const { get, post, seedShop, signIn, deliveryWithCourier } = routeHarness()

const german = { 'accept-language': 'de' }
const dutch = { 'accept-language': 'nl' }

describe('a thing that is not there', () => {
  test('a business that is not listed, in the buyer\'s language', async () => {
    expect(await get('/businesses/not-a-place')).toMatchObject({ status: 404, body: { code: 'business_not_found', message: 'That place is not listed.' } })
    expect(await get('/businesses/not-a-place', german)).toMatchObject({ status: 404, body: { code: 'business_not_found', message: 'Dieser Ort ist nicht eingetragen.' } })
    expect(await get('/businesses/not-a-place/menu', dutch)).toMatchObject({ status: 404, body: { code: 'business_not_found', message: 'Deze plek staat niet vermeld.' } })
    expect(await get('/businesses/not-a-place/questions')).toMatchObject({ status: 404, body: { code: 'business_not_found' } })
    expect(await get('/businesses/not-a-place/waitlist')).toMatchObject({ status: 404, body: { code: 'business_not_found' } })
  })

  test('stored media of an unknown kind, or that does not exist', async () => {
    expect(await get('/media/secrets/00000000-0000-4000-8000-000000000000')).toMatchObject({ status: 404, body: { code: 'not_found', message: 'Not found.' } })
    expect(await get('/media/businesses/00000000-0000-4000-8000-000000000000', german)).toMatchObject({ status: 404, body: { code: 'not_found', message: 'Nicht gefunden.' } })
  })

  test('a person, a list, a group order and a social card that do not exist', async () => {
    expect(await get('/people/nobody-000000')).toMatchObject({ status: 404, body: { code: 'profile_not_found', message: 'Nobody here by that name.' } })
    expect(await get('/lists/no-such-list')).toMatchObject({ status: 404, body: { code: 'list_not_found' } })
    expect(await get('/groups/NOPE42/split', { 'x-visitor': 'refusalsfixtureguest' })).toMatchObject({ status: 404, body: { code: 'group_not_found' } })
    expect(await get('/og/place/not-a-place.jpg')).toMatchObject({ status: 404, body: { code: 'not_found' } })
  })

  test('an address that is not the buyer\'s to remove', async () => {
    expect(await post('/addresses/999999/remove', {}, { 'x-visitor': 'refusalsfixtureguest' }))
      .toMatchObject({ status: 404, body: { code: 'address_not_found', message: 'Address not found.' } })
  })

  test('a question somebody else asked cannot be taken down', async () => {
    const token = await signIn()
    expect(await post('/questions/999999/withdraw', {}, { authorization: `Bearer ${token}` }))
      .toMatchObject({ status: 404, body: { code: 'withdraw_not_yours', message: 'Not yours to take down.' } })
  })
})

describe('a courier\'s stops move in order', () => {
  test('each refusal names what is wrong', async () => {
    const { headers, pickup } = await deliveryWithCourier()

    expect(await post(`${pickup}/jump`, {}, headers)).toMatchObject({ status: 422, body: { code: 'stop_action_invalid' } })
    expect(await post(`${pickup}/complete`, {}, headers)).toMatchObject({ status: 422, body: { code: 'stop_not_started', message: 'Start the stop before completing it.' } })
    expect((await post(`${pickup}/start`, {}, headers)).status).toBe(200)
    expect(await post(`${pickup}/start`, {}, { ...headers, ...german })).toMatchObject({ status: 422, body: { code: 'stop_underway', message: 'Dieser Stopp läuft bereits.' } })
    expect(await post(`${pickup}/fail`, { reason: '' }, headers)).toMatchObject({ status: 422, body: { code: 'stop_reason_required' } })
  })

  test('an offer answer must say yes or no', async () => {
    const { headers, offerId } = await deliveryWithCourier()

    expect(await post(`/delivery-offers/${offerId}/respond`, { accept: 'maybe' }, headers))
      .toMatchObject({ status: 422, body: { code: 'offer_decision_required' } })
  })
})

describe('operations input', () => {
  test('a ledger party, a listing action and a review decision outside the choices are refused with codes', async () => {
    const { businessId } = seedShop()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }

    expect(await get(`/money/nobody/${businessId}`, admin)).toMatchObject({ status: 422, body: { code: 'party_invalid' } })
    expect(await post('/admin/listings/a-shop/erase', {}, admin)).toMatchObject({ status: 422, body: { code: 'listing_action_invalid' } })
    expect(await post('/admin/review-flags/1/decide', { decision: 'shrug' }, admin)).toMatchObject({ status: 422, body: { code: 'review_report_invalid' } })
  })
})
