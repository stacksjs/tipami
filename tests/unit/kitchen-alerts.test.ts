import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chooseKitchenSound, createArrivalWatch, waitingOrders } from '../../resources/functions/kitchen-alerts'
import { refreshDatabase } from '../support/database'
import { templatePage } from '../support/template-page'

/** A new order has to be noticed by somebody who is not looking at the board. */

refreshDatabase()
const { all, answers, page, settle, shown, signedIn, until } = await templatePage()

const ticket = (id: number, extra: Record<string, unknown> = {}) => ({ id, number: `T-${id}`, status: 'PENDING', awaitingPayment: false, orderType: 'PICKUP', placedAt: '2026-12-22T19:00:00Z', minutesAgo: 1, totalCents: 1900, currency: 'usd', customerName: 'Ada', items: [], canSubstitute: false, note: '', giftMessage: '', giftRecipient: '', priority: false, ...extra }) as any

describe('which orders are new', () => {
  test('none on the first read of a board, and each later one once', () => {
    const watch = createArrivalWatch()
    expect(watch.read('nonna', [ticket(1), ticket(2)])).toEqual([])
    expect(watch.read('nonna', [ticket(1), ticket(3)]).map(order => order.id)).toEqual([3])
    expect(watch.read('nonna', [ticket(2), ticket(3)])).toEqual([])
    // Another restaurant's board starts afresh.
    expect(watch.read('zia', [ticket(9)])).toEqual([])
  })

  test('an unpaid order is new once it is paid', () => {
    const watch = createArrivalWatch()
    watch.read('nonna', [])
    expect(watch.read('nonna', [ticket(4, { awaitingPayment: true })])).toEqual([])
    expect(waitingOrders([ticket(4, { awaitingPayment: true })])).toEqual([])
    expect(watch.read('nonna', [ticket(4)]).map(order => order.id)).toEqual([4])
  })
})

describe('the kitchen board', () => {
  const place = { id: 3, slug: 'nonna', name: 'Nonna', type: 'restaurant', city: 'LA', offersDineIn: false, role: 'owner' }
  let active = [ticket(9)]
  const board = () => ({ business: { id: 3, slug: 'nonna', name: 'Nonna', type: 'restaurant', currency: 'usd', timeZone: 'America/Los_Angeles', selfDelivery: false, isFarm: false, isHomeKitchen: false }, active, completed: [], today: { orders: 1, grossCents: 1900, netCents: 1700 } })

  /* A browser that allows sound only after a tap, and lets go of a wake lock on request. */
  let notes = 0
  let tapped = false
  const locks = { held: 0, asked: 0 }
  class FakeAudio {
    state = 'suspended'
    currentTime = 0
    destination = {}
    resume() {
      if (!tapped)
        return new Promise<void>(() => {})
      this.state = 'running'
      return Promise.resolve()
    }

    createOscillator() {
      return { frequency: {}, connect: (next: unknown) => next, start: () => { notes++ }, stop() {} }
    }

    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (next: unknown) => next }
    }

    close() {
      return Promise.resolve()
    }
  }

  const wait = globalThis.setTimeout
  beforeEach(() => {
    active = [ticket(9)]
    notes = 0
    tapped = false
    locks.held = 0
    locks.asked = 0
    ;(globalThis as any).AudioContext = FakeAudio
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
      request: () => {
        locks.held++
        locks.asked++
        return Promise.resolve({ addEventListener() {}, release: () => {
          locks.held--
          return Promise.resolve()
        } })
      },
    } })
    // The board reads itself again every eight seconds; here, almost at once.
    globalThis.setTimeout = ((run: () => void, ms = 0, ...rest: unknown[]) => wait(run, ms >= 5_000 && ms < 100_000 ? 60 : ms, ...rest)) as typeof setTimeout
  })
  afterEach(() => {
    globalThis.setTimeout = wait
    delete (globalThis as any).AudioContext
  })

  async function open() {
    const account = signedIn({ businesses: [place] })
    answers(url => url === '/api/me' ? Response.json({ data: account }) : url.endsWith('/board') ? Response.json({ data: board() }) : undefined)
    await page('kitchen.stx')
    await until(() => shown(/#9/), 'the board')
  }

  const toggle = () => all('[data-testid="kitchen-sound"]')[0] as HTMLButtonElement
  const note = () => document.querySelector('[data-testid="kitchen-arrivals"]')!.textContent

  test('counts the waiting orders in the title, says a new one, and keeps the screen awake', async () => {
    await open()
    await until(() => document.title.startsWith('(1) '), 'the count')
    expect(note()).toBe('')
    expect(notes).toBe(0)
    expect(locks).toEqual({ held: 1, asked: 1 })

    active = [ticket(9), ticket(10)]
    await until(() => note()!.includes('New order #10'), 'the announcement')
    expect(document.title).toStartWith('(2) ')
    // Nobody asked for sound.
    expect(notes).toBe(0)

    active = [ticket(9, { status: 'PROCESSING' }), ticket(10, { status: 'PROCESSING' })]
    await until(() => !document.title.startsWith('('), 'the count to go')
    expect(document.title.length).toBeGreaterThan(0)
  })

  test('chimes for a new order once sound is on, and remembers the choice', async () => {
    await open()
    expect(toggle().getAttribute('aria-pressed')).toBe('false')
    tapped = true
    toggle().click()
    // It plays once, so the cook knows what to listen for.
    await until(() => notes === 2, 'the sample')
    expect(toggle().getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem('tipami.kitchen-sound')).toBe('on')

    active = [ticket(9), ticket(11), ticket(12)]
    await until(() => notes === 4, 'the chime')
    expect(note()).toContain('2 new orders: #11, #12')
    await settle(200)
    expect(notes).toBe(4)

    toggle().click()
    active = [...active, ticket(13)]
    await until(() => note()!.includes('#13'), 'the announcement')
    expect(notes).toBe(4)
    expect(localStorage.getItem('tipami.kitchen-sound')).toBeNull()
  })

  test('says when the browser holds a remembered sound back, until somebody taps', async () => {
    chooseKitchenSound(true)
    await open()
    await until(() => shown(/holding the sound back/), 'the hint')
    tapped = true
    window.dispatchEvent(new Event('pointerdown'))
    await until(() => !shown(/holding the sound back/), 'the hint to go')
    active = [ticket(9), ticket(14)]
    await until(() => notes === 2, 'the chime')
  })
})
