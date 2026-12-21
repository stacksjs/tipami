import { pageLocale, say } from '../functions/i18n'
import { ratingBars } from '../functions/place-details'
import { money } from '../functions/session'

/**
 * The place page's sentences that carry a value: a rating summary, a share's
 * cadence and box day, a review's stars. Pure, so the page and the section
 * components it renders (PlaceReviews, PlaceSharePlans) word them alike.
 */

export function stars(value: number): string {
  return '★'.repeat(value) + '☆'.repeat(5 - value)
}

export function cadence(value: string): string {
  if (value === 'weekly')
    return say('place.cadence_weekly', 'Every week')

  if (value === 'biweekly')
    return say('place.cadence_biweekly', 'Every other week')

  return say('place.cadence_monthly', 'Once a month')
}

/** How many people found a review useful, with the count where the sentence wants it. */
export function helpfulCount(count: number): string {
  return say('review.helpful_count', '{count} found this helpful').replace('{count}', String(count))
}

/**
 * A weekday, in the language being served.
 *
 * From `Intl` and the day number the API sends, rather than from a name the
 * API used to build out of an English constant. UTC so the server's zone
 * cannot shift the answer by a day.
 */
export function dayName(dayOfWeek: number): string {
  const locale = pageLocale()

  // 2024-01-07 was a Sunday.
  return new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' })
    .format(new Date(Date.UTC(2024, 0, 7 + Number(dayOfWeek))))
}

/** How often a box comes, phrased the way the language phrases it. */
export function everyDay(dayOfWeek: number): string {
  return say('place.every_day', '{day}s').replace('{day}', dayName(dayOfWeek))
}

/** The line under a chosen share: what it costs, and when it is ready. */
export function boxLine(plan: any): string {
  if (!plan)
    return ''

  return say('place.box_ready_on', '{price} a box, ready on {day}s. Pause it whenever you are away.')
    .replace('{price}', money(Number(plan.priceCents)))
    .replace('{day}', dayName(Number(plan.dayOfWeek)))
}

/** What one star in the picker means, for anything not looking at colour. */
export function starLabel(star: number): string {
  return say('review.stars_of_five', '{count} of 5').replace('{count}', String(star))
}

/** What a reviewer says they ordered. */
export function dishesLine(dishes: string): string {
  return say('review.dishes_label', 'Ordered: {dishes}').replace('{dishes}', String(dishes))
}

/** The rating line beside the reviews heading. */
export function ratingSummary(stats: any): string {
  if (!stats)
    return ''

  return say('place.rating_summary', '{average} average from {count}')
    .replace('{average}', String(stats.average))
    .replace('{count}', String(stats.count))
}

/** The line that confirms a share, up to the link into /shares. */
export function joinedLine(date: string): string {
  return say('place.joined_head', 'You are in. First box on {date}. Manage it at').replace('{date}', String(date))
}

/** The five-bar rating chart, which one average cannot replace. */
export function barsFrom(stats: any): Array<{ star: number, count: number, percent: number }> {
  return ratingBars(stats)
}
