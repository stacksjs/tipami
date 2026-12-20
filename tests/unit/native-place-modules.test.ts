import type { GroupBill } from '../../app/Actions/Order/group-split'
import type { NativeBasketLine } from '../../resources/lib/native-checkout'
import type { NativeGroup } from '../../resources/lib/native-group-order'
import type { MenuSection } from '../../resources/lib/native-place-menu'
import { describe, expect, test } from 'bun:test'
import { MAX_LINE_QUANTITY } from '../../app/Actions/Order/order-limits'
import { billReadyToPlace, groupBannerCopy, groupCodeFrom, groupLineCents } from '../../resources/lib/native-group-order'
import { reservationDate } from '../../resources/lib/native-place-actions'
import { appendUnseen, removalTarget, removedBefore, repliesOf, replyPage } from '../../resources/lib/native-place-community'
import { basketQuantities, basketWithOneLess, basketWithOneMore, filterMenuSections, lastLineOf, proofLabel } from '../../resources/lib/native-place-menu'
import { readReviewsAnswer, reviewsPath } from '../../resources/lib/native-place-reviews'
import { nativeInputText } from '../../resources/lib/native-signal'

/*
 * The logic the native place screen moved out of its script into
 * resources/lib: deciding what the menu shows, how the basket changes, what
 * the group order and the questions say, and the paths and dates sent.
 */

const copy = { t: (key: string, values?: Record<string, unknown>) => values ? `${key} ${JSON.stringify(values)}` : key }
const noDiet = { dietaryTags: [], allergenExclusions: [] }

function line(productId: number, quantity: number, key = `k${productId}`): NativeBasketLine {
  return { key, productId, quantity, modifierIds: [], notes: '', name: `Dish ${productId}`, labels: [], unitCents: 500 } as NativeBasketLine
}

function section(name: string, items: Array<{ id: number, name: string, description?: string, dietaryTags?: string[] }>): MenuSection {
  return { name, items } as unknown as MenuSection
}

describe('native place menu', () => {
  const sections = [
    section('Mains', [{ id: 1, name: 'Falafel wrap', dietaryTags: ['vegan'] }, { id: 2, name: 'Chicken plate' }]),
    section('Sweets', [{ id: 3, name: 'Baklava', description: 'Honey and pistachio' }]),
  ]

  test('a search or a diet leaves only the sections that still hold a dish', () => {
    expect(filterMenuSections(sections, '', 'all', noDiet)).toBe(sections)
    expect(filterMenuSections(sections, 'pistachio', 'all', noDiet).map(entry => entry.name)).toEqual(['Sweets'])
    const vegan = filterMenuSections(sections, '', 'vegan', noDiet)
    expect(vegan.map(entry => entry.items.map(item => item.id))).toEqual([[1]])
  })

  test('the basket counts each dish across its lines and changes one line at a time', () => {
    const cart = [line(1, 2, 'a'), line(1, 1, 'b'), line(2, 1, 'c')]
    expect(basketQuantities(cart)).toEqual({ 1: 3, 2: 1 })
    expect(lastLineOf(cart, 1)?.key).toBe('b')
    expect(basketWithOneMore(cart, 'c')).toEqual([line(1, 2, 'a'), line(1, 1, 'b'), line(2, 2, 'c')])
    expect(basketWithOneMore(cart, 'missing')).toBe(cart)
    expect(basketWithOneMore([line(4, MAX_LINE_QUANTITY)], 'k4')).toBe('limit')
    expect(basketWithOneLess(cart, 'b')).toEqual([line(1, 2, 'a'), line(2, 1, 'c')])
    expect(basketWithOneLess(cart, 'a')[0]!.quantity).toBe(1)
  })

  test('social proof names the first people and counts the rest', () => {
    expect(proofLabel(copy, undefined)).toBe('')
    expect(proofLabel(copy, { tasters: [{ name: 'Ana' }] })).toContain('social.loved_by_one')
    expect(proofLabel(copy, { tasters: [{ name: 'Ana' }, { name: 'Bo' }] })).toContain('social.loved_by_two')
    expect(proofLabel(copy, { people: [{ name: 'Ana' }], total: 4 })).toBe('social.loved_by_many {"first":"Ana","count":3}')
  })
})

describe('native group order', () => {
  test('only a well-formed code from a link opens a group', () => {
    expect(groupCodeFrom('ABCDEFGHIJKLMNOPQRST')).toBe('abcdefghijklmnopqrst')
    expect(groupCodeFrom('short')).toBe('')
    expect(groupCodeFrom(42)).toBe('')
  })

  test('the banner says what state the group is in, for whom', () => {
    const group = { status: 'open', split: false, isHost: false, hostName: 'Ana' } as unknown as NativeGroup
    expect(groupBannerCopy(null)).toBeNull()
    expect(groupBannerCopy(group)).toEqual({ key: 'group_order.banner_guest', values: { name: 'Ana' } })
    expect(groupBannerCopy({ ...group, isHost: true })).toEqual({ key: 'group_order.banner_host' })
    expect(groupBannerCopy({ ...group, status: 'ordered' }, 'cancelled')).toEqual({ key: 'group_order.cancelled' })
    expect(groupBannerCopy({ ...group, split: true, status: 'expired' })).toEqual({ key: 'group_order.payment_closed' })
  })

  test('the host places a split table only once everybody has paid', () => {
    const bill = { status: 'locked', isHost: true, diners: [{ status: 'paid' }, { status: 'paid' }] } as unknown as GroupBill
    expect(billReadyToPlace(bill)).toBe(true)
    expect(billReadyToPlace({ ...bill, diners: [{ status: 'paid' }, { status: 'pending' }] } as unknown as GroupBill)).toBe(false)
    expect(billReadyToPlace({ ...bill, isHost: false })).toBe(false)
    expect(billReadyToPlace(null)).toBe(false)
  })

  test('a member\'s lines add up to what they ordered', () => {
    expect(groupLineCents({ lines: [{ lineCents: 500 }, { lineCents: 100 }] } as any)).toBe(600)
  })
})

describe('native place questions', () => {
  test('a thread pages its replies and never repeats one', () => {
    const replies = Array.from({ length: 3 }, (_, index) => ({ id: index + 1 })) as any[]
    expect(replyPage(7, replies, 0, 2)).toEqual({ id: 7, replies: replies.slice(0, 2), nextOffset: 2 })
    expect(replyPage(7, replies, 0, 5).nextOffset).toBeNull()
    expect(appendUnseen([{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }])).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
  })

  test('a question card shows its open thread, and a withdrawn question leaves a note in its place', () => {
    const question = { id: 4, answers: [{ id: 1 }] } as any
    expect(repliesOf(null, question)).toEqual([{ id: 1 }])
    expect(repliesOf({ id: 4, replies: [{ id: 9 }] as any, nextOffset: null }, question)).toEqual([{ id: 9 }])
    expect(removalTarget({ id: 4 })).toBe(4)
    expect(removalTarget({ before: 5 })).toBeNull()
    expect(removedBefore({ before: null }, null)).toBe(true)
    expect(removedBefore({ id: 4 }, 4)).toBe(false)
  })
})

describe('native place reviews, bookings and inputs', () => {
  test('reviews are read a page at a time, in an order, for a search', () => {
    expect(reviewsPath('cafe one', 2, 'highest', '  pho ')).toBe('/api/businesses/cafe%20one/reviews?page=2&sort=highest&q=pho')
    expect(reviewsPath('cafe', 1, 'newest', '')).toBe('/api/businesses/cafe/reviews?page=1&sort=newest')
    const answer = readReviewsAnswer({ ok: true, body: { data: { reviews: [{ id: 1 }], pagination: { has_more_pages: true }, stats: { count: 0 }, canReview: true } } })
    expect(answer).toMatchObject({ reviews: [{ id: 1 }], page: { hasMore: true }, stats: null, canReview: true, ratePath: null })
    expect(readReviewsAnswer(null).reviews).toEqual([])
  })

  test('a table is booked for today or a later day', () => {
    const noon = Date.UTC(2026, 11, 20, 12)
    expect(reservationDate(0, noon)).toBe('2026-12-20')
    expect(reservationDate(1, noon)).toBe('2026-12-21')
  })

  test('a component reads what was typed from the input event', () => {
    expect(nativeInputText({ target: { value: 'Ana' } })).toBe('Ana')
    expect(nativeInputText(null)).toBe('')
  })
})
