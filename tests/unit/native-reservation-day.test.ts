import type { NativePlaceActionsPage } from '../../resources/lib/native-place-actions'
import { expect, test } from 'bun:test'
import { nativePlaceActions } from '../../resources/lib/native-place-actions'

const signal = <T>(value: T) => Object.assign(() => value, { set: (next: T) => { value = next } })

/** A place screen on a slow network: the test answers each request for times itself. */
function screen() {
  const reads: Array<{ path: string, answer: (day: string) => void }> = []
  const posted: any[] = []
  const page: any = {
    slug: 'nonna',
    active: () => true,
    copy: { t: (key: string) => key },
    resPartySize: signal(2),
    resDayOffset: signal(0),
    resSlots: signal<any[]>([]),
    resDate: signal(''),
    resLoadFailed: signal(false),
    resBookingOpen: signal(true),
    resSelectedSlot: signal(''),
    resGuestName: signal('Maya'),
    resBusy: signal(false),
    resError: signal(''),
    resConfirmed: signal(null),
    api: {
      readPublic: (path: string) => new Promise((resolve) => {
        reads.push({ path, answer: day => resolve({ ok: true, body: { data: { date: day, slots: [{ time: '19:00', label: '19:00' }] } } }) })
      }),
      bindSession: async () => ({ send: async (_path: string, _method: string, body: any) => {
        posted.push(body)
        return { ok: true, body: { data: { confirmationCode: 'C1', reservedDate: body.date, timeLabel: body.time, partySize: 2 } } }
      } }),
    },
  }
  return { page, reads, posted, ...nativePlaceActions(page as NativePlaceActionsPage) }
}

test('a table is never booked for the day that was on screen before', async () => {
  const { page, reads, posted, loadReservationSlots, chooseReservationDay, submitReservation } = screen()
  const today = loadReservationSlots()
  reads[0]!.answer('2026-12-22')
  await today
  page.resSelectedSlot.set('19:00')

  const tomorrow = chooseReservationDay(1)
  expect(reads[1]!.path).toContain('day=1')
  await submitReservation()
  expect(posted).toEqual([])
  expect(page.resError()).toBe('dine_out.reservation_invalid_time')

  reads[1]!.answer('2026-12-23')
  await tomorrow
  page.resSelectedSlot.set('19:00')
  await submitReservation()
  expect(posted).toMatchObject([{ date: '2026-12-23', time: '19:00' }])
})
