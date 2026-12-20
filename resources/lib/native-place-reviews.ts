import type { I18n } from '@stacksjs/i18n/client'
import type { NativeCraft } from '@stacksjs/stx/native'
import type { ReviewSort, ReviewStats } from '../functions/place-details'
import type { NativeApi } from '../functions/native-api'
import type { NativeReadable, NativeWritable } from './native-signal'
import { appendUnseen } from './native-place-community'

/*
 * A place's reviews on the native place screen: the server pages, sorts and
 * searches them, and says what this reader may do (write one, or rate the
 * order they placed). Votes, reports and a new review go from here too. The
 * screen declares the signals and hands them in.
 */

export interface ReviewPageState { page: number, hasMore: boolean, loadingMore: boolean, failed: boolean }
export type ReportOutcome = 'sent' | 'duplicate' | 'failed'

/** Where one page of reviews is read, in this order and for this search. */
export function reviewsPath(slug: string, page: number, sort: ReviewSort, query: string): string {
  const params = new URLSearchParams({ page: String(page), sort })
  if (query.trim())
    params.set('q', query.trim())
  return `/api/businesses/${encodeURIComponent(slug)}/reviews?${params}`
}

/** The first page of reviews, the chart, and what this reader may do, from what the endpoint said. */
export function readReviewsAnswer(response: { ok: boolean, body: any } | null) {
  const data = response?.ok ? response.body?.data : null
  return {
    reviews: Array.isArray(data?.reviews) ? data.reviews as any[] : [],
    page: { page: 1, hasMore: data?.pagination?.has_more_pages === true, loadingMore: false, failed: false } as ReviewPageState,
    stats: data?.stats && Number(data.stats.count) > 0 ? data.stats as ReviewStats : null,
    canReview: data?.canReview === true,
    wroteOne: data?.wroteOne === true,
    ratePath: typeof data?.ratePath === 'string' && data.ratePath ? data.ratePath as string : null,
  }
}

/** Who wrote a review, and whether they ordered. A review with no title is headed by its author's name, so this does not say it again. */
export function reviewByline(copy: Pick<I18n, 't'>, review: { title?: string, authorName: string, verified?: boolean }): string {
  return [review.title ? review.authorName : '', review.verified ? copy.t('native.basket.verified_order') : ''].filter(Boolean).join(' · ')
}

/** "4.5 from 12 reviews", in the reader's language. */
export function ratingLine(copy: Pick<I18n, 't' | 'locale'>, stats: ReviewStats | null): string {
  return stats
    ? copy.t('place.rating_summary', { average: new Intl.NumberFormat(copy.locale, { maximumFractionDigits: 1 }).format(Number(stats.average)), count: stats.count })
    : ''
}

export interface NativeReviewsPage {
  craft: NativeCraft
  api: Pick<NativeApi, 'send'>
  copy: I18n
  slug: string
  active: () => boolean
  /** Which load of the place this is: a reload makes older answers stale. */
  loadVersion: () => number
  /** Whose screen it is: a vote answered for a previous shopper is dropped. */
  shopper: () => unknown
  reviews: NativeWritable<any[]>
  reviewSort: NativeReadable<ReviewSort>
  reviewQuery: NativeReadable<string>
  reviewStats: NativeWritable<ReviewStats | null>
  reviewPage: NativeWritable<ReviewPageState>
  wroteReview: NativeWritable<boolean>
  canReview: NativeWritable<boolean>
  ratePath: NativeWritable<string | null>
  votingReview: NativeWritable<number | null>
  reportingReview: NativeWritable<number | null>
  reportReason: NativeWritable<string>
  reportDetails: NativeWritable<string>
  reportBusy: NativeWritable<boolean>
  reportResults: NativeWritable<Record<number, ReportOutcome>>
  draftRating: NativeWritable<number>
  draftName: NativeReadable<string>
  draftTitle: NativeWritable<string>
  draftBody: NativeWritable<string>
  draftDishes: NativeWritable<string>
  postingReview: NativeWritable<boolean>
  reviewError: NativeWritable<string>
}

export function nativePlaceReviews(page: NativeReviewsPage) {
  const { craft, api, copy, slug, reviews, reviewPage } = page
  let reviewVersion = 0

  const pathFor = (number: number) => reviewsPath(slug, number, page.reviewSort(), page.reviewQuery())

  function applyReviews(response: { ok: boolean, body: any } | null) {
    const answer = readReviewsAnswer(response)
    reviews.set(answer.reviews)
    reviewPage.set(answer.page)
    page.reviewStats.set(answer.stats)
    page.canReview.set(answer.canReview)
    page.wroteReview.set(answer.wroteOne)
    page.ratePath.set(answer.ratePath)
  }

  async function loadReviews(clearOnFailure = false) {
    const load = page.loadVersion()
    const version = ++reviewVersion
    const response = await api.send(pathFor(1)).catch(() => null)
    if (page.active() && load === page.loadVersion() && version === reviewVersion && (response?.ok || clearOnFailure))
      applyReviews(response)
  }

  async function loadMoreReviews() {
    const current = reviewPage()
    if (current.loadingMore || !current.hasMore)
      return
    const load = page.loadVersion()
    const version = reviewVersion
    reviewPage.set({ ...current, loadingMore: true, failed: false })
    const response = await api.send(pathFor(current.page + 1)).catch(() => null)
    if (!page.active() || load !== page.loadVersion() || version !== reviewVersion)
      return
    const more = response?.ok && Array.isArray(response.body?.data?.reviews) ? response.body.data.reviews as any[] : null
    if (!more) {
      reviewPage.set({ ...current, loadingMore: false, failed: true })
      return
    }
    // A review posted meanwhile shifts the pages by one; it is shown once.
    reviews.set(appendUnseen(reviews(), more))
    reviewPage.set({ page: current.page + 1, hasMore: response?.body?.data?.pagination?.has_more_pages === true, loadingMore: false, failed: false })
  }

  async function voteReview(review: { id: number }) {
    if (page.votingReview() !== null)
      return
    const shopper = page.shopper()
    page.votingReview.set(review.id)
    try {
      const response = await api.send(`/api/reviews/${review.id}/helpful`, 'POST', { helpful: true })
      if (!page.active() || shopper !== page.shopper() || !response.ok)
        return
      reviewVersion++
      void craft.haptics?.selection?.()
      const voted = response.body?.data?.voted === true
      const helpfulCount = Number(response.body?.data?.helpfulCount ?? 0)
      reviews.set(reviews().map(entry => entry.id === review.id ? { ...entry, votedByMe: voted, helpfulCount } : entry))
    }
    catch {}
    finally {
      if (page.active())
        page.votingReview.set(null)
    }
  }

  function toggleReport(id: number) {
    page.reportReason.set('')
    page.reportDetails.set('')
    page.reportingReview.set(page.reportingReview() === id ? null : id)
  }

  async function sendReport(id: number) {
    if (page.reportBusy() || !page.reportReason())
      return
    page.reportBusy.set(true)
    let outcome: ReportOutcome = 'failed'
    try {
      const response = await api.send(`/api/reviews/${id}/flag`, 'POST', { reason: page.reportReason(), details: page.reportDetails().trim() })
      outcome = response.ok ? 'sent' : response.status === 409 ? 'duplicate' : 'failed'
    }
    catch {}
    finally {
      if (page.active()) {
        page.reportBusy.set(false)
        page.reportResults.set({ ...page.reportResults(), [id]: outcome })
        if (outcome !== 'failed')
          page.reportingReview.set(null)
      }
    }
  }

  async function postReview() {
    if (page.postingReview() || page.draftRating() < 1)
      return
    page.postingReview.set(true)
    page.reviewError.set('')
    try {
      const response = await api.send(`/api/businesses/${encodeURIComponent(slug)}/reviews`, 'POST', {
        rating: page.draftRating(),
        authorName: page.draftName().trim() || 'Guest',
        title: page.draftTitle().trim(),
        body: page.draftBody().trim(),
        dishes: page.draftDishes().trim(),
      })
      if (!page.active())
        return
      if (!response.ok) {
        page.reviewError.set(String(response.body?.message || copy.t('common.error')))
        return
      }
      void craft.haptics?.notification?.('success')
      page.draftRating.set(0)
      page.draftTitle.set('')
      page.draftBody.set('')
      page.draftDishes.set('')
      await loadReviews()
    }
    catch {
      if (page.active())
        page.reviewError.set(copy.t('common.error'))
    }
    finally {
      if (page.active())
        page.postingReview.set(false)
    }
  }

  /** Rating an order is a screen of its own, reached by the order's own link. */
  async function openRateOrder() {
    const path = page.ratePath()
    if (path)
      await craft.navigation.open(path)
  }

  return { loadReviews, loadMoreReviews, voteReview, toggleReport, sendReport, postReview, openRateOrder }
}
