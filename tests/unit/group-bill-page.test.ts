import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { translateFor } from '../../app/Actions/Locale/translate'
import { down, mountedPages } from '../support/mounted-page'

/** The bill each person at a group order pays from (resources/views/payment/group.stx). */

const code = 'b'.repeat(32)
const { answers, page, press, until, words } = await mountedPages(`https://tipami.test/payment/group?group=${code}`)

const bill = {
  businessName: 'Nonna', businessSlug: 'nonna', fulfilment: 'pickup', status: 'locked', isHost: false, hasCard: false, canReopen: false,
  scheduledFor: '2026-12-24T18:30:00Z', timeZone: 'Europe/Berlin', placeBy: null, trackingToken: null, receipt: null,
  items: [{ rowKey: 'a', quantity: 2, name: 'Cacio e Pepe', totalCents: 3800 }],
  discountCents: 500, includedTaxCents: 0,
  share: { uuid: 'share-1', status: 'pending', currency: 'eur', amountCents: 3300, feeShareCents: 0, taxShareCents: 0, tipShareCents: 0 },
  diners: [{ rowKey: 'd', name: 'Ada', mine: true, status: 'pending' }],
  checkout: null,
}

// The bill reads itself again every five seconds; here, almost at once.
const wait = globalThis.setTimeout
let polls = true
beforeEach(() => {
  polls = true
  globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: unknown[]) => wait(run, polls && ms >= 3_000 && ms < 60_000 ? 50 : ms, ...rest)) as typeof setTimeout
})
afterEach(() => {
  polls = false
  globalThis.setTimeout = wait
})

const unavailable = translateFor('group_order.unavailable', 'en')
const notUpdating = translateFor('group_order.not_updating', 'en')

async function open(answer: () => Response, lang = 'en') {
  document.documentElement.lang = lang
  history.replaceState(null, '', `/payment/group?group=${code}`)
  const calls = answers(url => url.endsWith('/split/mine') ? answer() : undefined)
  await page('payment/group.stx')
  return calls
}

const reads = (calls: string[]) => calls.filter(call => call.endsWith('/split/mine')).length

describe('a group bill', () => {
  test('stays, card form and all, while the server has a bad moment', async () => {
    let answer = () => Response.json({ data: bill })
    const calls = await open(() => answer())
    await until(() => words().includes('Cacio e Pepe'), 'the bill')
    press(/Pay my share/)
    await until(() => document.querySelector('[data-share-pay]') === null, 'the card form')

    answer = down
    await until(() => words().includes(notUpdating), 'the notice')
    expect(words()).toContain('Cacio e Pepe')
    expect(words()).toContain(translateFor('group_order.stop_card', 'en'))
    expect(words()).not.toContain(unavailable)

    // It keeps asking, and the notice goes with the next good answer.
    const asked = reads(calls)
    await until(() => reads(calls) > asked + 1, 'another try')
    answer = () => Response.json({ data: { ...bill, hasCard: true } })
    await until(() => !words().includes(notUpdating), 'the notice to go')
    expect(words()).toContain('Cacio e Pepe')
  })

  test.each([401, 403, 404, 410])('goes at once when the answer is %d, and nothing asks again', async (status) => {
    let answer = () => Response.json({ data: bill })
    const calls = await open(() => answer())
    await until(() => words().includes('Cacio e Pepe'), 'the bill')
    answer = () => new Response('', { status })
    await until(() => words().includes(unavailable), 'the refusal')
    expect(words()).not.toContain('Cacio e Pepe')
    const asked = reads(calls)
    await new Promise(resolve => wait(resolve, 250))
    expect(reads(calls)).toBe(asked)
  })

  test('comes by itself when only the first read failed', async () => {
    let answer = down
    await open(() => answer())
    await until(() => words().includes(unavailable), 'the failure')
    answer = () => Response.json({ data: bill })
    await until(() => words().includes('Cacio e Pepe'), 'the bill')
    expect(words()).not.toContain(unavailable)
  })

  test('writes the discount with its minus, and the time in the page\'s language', async () => {
    await open(() => Response.json({ data: bill }), 'de')
    await until(() => words().includes('Cacio e Pepe'), 'the bill')
    expect(words()).toMatch(/-5,00\s€/)
    expect(words()).toMatch(/24\. Dez\.,? (?:um )?19:30/)
  })
})
