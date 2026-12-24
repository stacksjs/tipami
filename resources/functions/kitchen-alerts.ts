/**
 * How a kitchen notices an order without looking at the screen: which orders
 * on a board are new, and the chime that says so.
 */
import type { BoardOrder } from '../../app/Actions/Merchant/board'
import { storageKey } from '../lib/storage-keys'

/** Orders nobody has started yet. One still waiting for its payment is not the kitchen's to start. */
export function waitingOrders(orders: BoardOrder[]): BoardOrder[] {
  return orders.filter(order => order.status === 'PENDING' && !order.awaitingPayment)
}

/**
 * The orders that came in since the last read of the same board.
 *
 * The first read of a board brings nothing new: those orders were there before
 * anybody opened it. An unpaid order counts once its payment is through, which
 * is when the kitchen may start it.
 */
export function createArrivalWatch() {
  let business = ''
  let seen = new Set<number>()

  return {
    read(slug: string, orders: BoardOrder[]): BoardOrder[] {
      const payable = orders.filter(order => !order.awaitingPayment)
      const first = slug !== business
      const arrived = first ? [] : payable.filter(order => !seen.has(order.id))
      if (first) {
        business = slug
        seen = new Set()
      }
      for (const order of payable)
        seen.add(order.id)
      return arrived
    },
  }
}

export interface Chime {
  /** Ask the browser to allow sound. Only works from a tap or a key press; resolves whether it did. */
  unlock: () => Promise<boolean>
  /** Two rising notes. Resolves false when the browser kept them silent. */
  play: () => Promise<boolean>
  /** Whether sound would be heard now. */
  ready: () => boolean
  close: () => void
}

/** Two notes, `[start in seconds, hertz]`, a fourth apart: heard over an extractor fan, and not an alarm. */
const NOTES = [[0, 880], [0.18, 1174.66]] as const
const NOTE_SECONDS = 0.5

export function createChime(open: () => AudioContext = () => new AudioContext()): Chime {
  let context: AudioContext | null = null

  function sound(): AudioContext | null {
    try {
      context ??= open()
    }
    catch {
      // No Web Audio here.
    }
    return context
  }

  const ready = () => context?.state === 'running'

  async function unlock(): Promise<boolean> {
    const audio = sound()
    if (audio && audio.state !== 'running') {
      // Outside a gesture the browser leaves this pending instead of refusing it.
      await Promise.race([audio.resume().catch(() => {}), new Promise(resolve => setTimeout(resolve, 400))])
    }
    return ready()
  }

  return {
    ready,
    unlock,
    async play() {
      if (!await unlock() || !context)
        return false
      const now = context.currentTime
      for (const [at, hertz] of NOTES) {
        const note = context.createOscillator()
        const loudness = context.createGain()
        note.type = 'triangle'
        note.frequency.value = hertz
        loudness.gain.setValueAtTime(0.0001, now + at)
        loudness.gain.exponentialRampToValueAtTime(0.6, now + at + 0.02)
        loudness.gain.exponentialRampToValueAtTime(0.0001, now + at + NOTE_SECONDS)
        note.connect(loudness).connect(context.destination)
        note.start(now + at)
        note.stop(now + at + NOTE_SECONDS)
      }
      return true
    },
    close() {
      void context?.close().catch(() => {})
      context = null
    },
  }
}

const SOUND = () => storageKey('kitchen-sound')

/** Whether this browser was asked to chime for new orders. */
export function kitchenSoundChosen(): boolean {
  try {
    return globalThis.localStorage?.getItem(SOUND()) === 'on'
  }
  catch {
    return false
  }
}

export function chooseKitchenSound(on: boolean): void {
  try {
    if (on)
      globalThis.localStorage?.setItem(SOUND(), 'on')
    else
      globalThis.localStorage?.removeItem(SOUND())
  }
  catch {
    // Without storage the choice lasts as long as the page.
  }
}
