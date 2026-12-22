import { basemap } from './map'
import { confirmShareAddress } from './csa-address'
import { say } from './i18n'
import { apiGet, send } from './session'
import { showToast } from './toast'

/**
 * What a place page does once it is on screen.
 *
 * The signals themselves are declared by the page, not here. stx builds a
 * page's setup by reading the signal declarations it can see in that page's own
 * script: a signal handed back from a factory and destructured into scope is
 * invisible to it, and the page then renders with every binding inert and
 * nothing logged. So the view declares the state and this module is handed it.
 *
 * The handlers live here because there are 280 generated place views and they
 * are committed. Inlining the logic would repeat two hundred lines in each to
 * say the same thing 280 times.
 */
export interface PlaceSignals {
  slug: string
  saved: any
  reviews: any
  /** Which page of reviews is on screen, whether there are more, and whether more are on their way. */
  reviewPage: any
  reviewSort: any
  reviewQuery: any
  /** Whether this reader has a review here, on whichever page it falls. */
  wroteOne: any
  stats: any
  canReview: any
  loadingReviews: any
  composer: any
  plans: any
  share: any
  claim: any
}

export function placeHandlers(page: PlaceSignals) {
  const { slug } = page

  /** Update one field of a grouped signal, keeping the rest. */
  function patch(signal: any, field: string, value: unknown): void {
    signal.set({ ...signal(), [field]: value })
  }

  const setComposer = (field: string, value: unknown) => patch(page.composer, field, value)
  function setShare(field: string, value: unknown): void {
    const choice = value as { offersPickup?: boolean, offersDelivery?: boolean } | null
    if (field === 'plan' && choice) {
      const state = page.share()
      if (!state.busy)
        page.share.set({ ...state, plan: choice, fulfilment: choice.offersPickup ? 'pickup' : 'delivery', error: '', unavailable: false })
      return
    }
    patch(page.share, field, value)
  }
  const setClaim = (field: string, value: unknown) => patch(page.claim, field, value)

  let savingBookmark = false
  const votingReviewIds = new Set<number>()

  async function loadSaved(): Promise<void> {
    try {
      const response = await apiGet('/api/saved')

      if (!response.ok)
        return

      const { data } = await response.json().catch(() => ({ data: [] }))

      page.saved.set(Array.isArray(data) && data.some((place: any) => place.slug === slug))
    }
    catch {}
  }

  async function toggleSave(): Promise<void> {
    if (savingBookmark)
      return
    savingBookmark = true
    try {
      const response = await send(`/api/businesses/${encodeURIComponent(slug)}/save`, { saved: !page.saved() }).catch(() => null)

      if (response?.ok) {
        const nextSaved = Boolean((await response.json().catch(() => ({}))).data?.saved)
        page.saved.set(nextSaved)
        showToast(
          nextSaved
            ? say('story.toast_saved', 'Saved to your places')
            : say('story.toast_removed', 'Removed from saved places'),
          nextSaved ? 'success' : 'default',
        )
      }
    }
    finally {
      savingBookmark = false
    }
  }

  /** One page of reviews in the order and with the words asked for; the server sorts and searches. */
  function reviewsPath(pageNumber: number): string {
    const query = new URLSearchParams({ page: String(pageNumber), sort: String(page.reviewSort() || 'newest') })
    const needle = String(page.reviewQuery() || '').trim()
    if (needle)
      query.set('q', needle)
    return `/api/businesses/${encodeURIComponent(slug)}/reviews?${query}`
  }

  // A newer request makes an older one's answer stale: typing outruns the network.
  let reviewRequest = 0

  async function loadReviews(): Promise<void> {
    const request = ++reviewRequest
    try {
      const response = await apiGet(reviewsPath(1))

      const data = response.ok ? (await response.json().catch(() => null))?.data : null
      if (request !== reviewRequest)
        return
      if (!data)
        return reviewsFailed()

      page.reviews.set(data.reviews)
      page.reviewPage.set({ page: 1, hasMore: data.pagination?.has_more_pages === true, loadingMore: false, error: '' })
      page.stats.set(data.stats)
      page.canReview.set(data.canReview)
      page.wroteOne.set(data.wroteOne === true)
      // An order from here that is waiting to be rated: the composer steps aside
      // for it, since rating the order writes the same review with more in it.
      setComposer('ratePath', data.ratePath || '')
    }
    catch {
      if (request === reviewRequest)
        reviewsFailed()
    }
    finally {
      if (request === reviewRequest)
        page.loadingReviews.set(false)
    }
  }

  /** The list could not be read. Said, because an empty list says "no reviews yet". */
  function reviewsFailed(): void {
    page.reviewPage.set({ ...page.reviewPage(), loadingMore: false, error: say('place.reviews_failed', 'The reviews could not be loaded.') })
  }

  async function loadMoreReviews(): Promise<void> {
    const current = page.reviewPage()
    if (current.loadingMore || !current.hasMore)
      return
    const request = reviewRequest
    const next = Number(current.page) + 1
    page.reviewPage.set({ ...current, loadingMore: true, error: '' })
    try {
      const response = await apiGet(reviewsPath(next))
      const { data } = response.ok ? await response.json().catch(() => ({ data: null })) : { data: null }
      if (request !== reviewRequest)
        return
      if (!data) {
        page.reviewPage.set({ ...current, loadingMore: false, error: say('reviews_tools.more_failed', 'Could not load more reviews. Try again.') })
        return
      }
      // A review posted meanwhile shifts the pages by one; it is shown once.
      const shown = new Set(page.reviews().map((review: { id: number }) => review.id))
      page.reviews.set([...page.reviews(), ...data.reviews.filter((review: { id: number }) => !shown.has(review.id))])
      page.reviewPage.set({ page: next, hasMore: data.pagination?.has_more_pages === true, loadingMore: false, error: '' })
    }
    catch {
      if (request === reviewRequest)
        page.reviewPage.set({ ...current, loadingMore: false, error: say('reviews_tools.more_failed', 'Could not load more reviews. Try again.') })
    }
  }

  let searchTimer: ReturnType<typeof setTimeout> | undefined
  /** Search as the reader types, once they pause. */
  function searchReviews(): void {
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => void loadReviews(), 250)
  }

  async function postReview(): Promise<void> {
    if (page.composer().posting)
      return
    setComposer('posting', true)
    const draft = page.composer()

    try {
      const response = await send(`/api/businesses/${encodeURIComponent(slug)}/reviews`, {
        rating: draft.rating,
        authorName: draft.authorName || 'Guest',
        title: draft.title,
        body: draft.body,
        dishes: draft.dishes,
      })

      if (!response.ok) {
        const payload = await response.json().catch(() => ({}))
        setComposer('error', payload.message || say('review.submit_failed', 'Could not post your review.'))
        return
      }

      setComposer('error', '')
      await loadReviews()
    }
    catch {
      setComposer('error', say('review.submit_failed', 'Could not post your review.'))
    }
    finally {
      setComposer('posting', false)
    }
  }

  async function vote(reviewId: number): Promise<void> {
    if (votingReviewIds.has(reviewId))
      return
    votingReviewIds.add(reviewId)
    try {
      const response = await send(`/api/reviews/${reviewId}/helpful`)

      if (response.ok) {
        const { data } = await response.json().catch(() => ({ data: null }))
        if (data) {
          page.reviews.set(page.reviews().map((review: { id: number }) => review.id === reviewId
            ? { ...review, votedByMe: data.voted === true, helpfulCount: Number(data.helpfulCount ?? 0) }
            : review))
        }
      }
    }
    catch {}
    finally {
      votingReviewIds.delete(reviewId)
    }
  }

  async function loadPlans(): Promise<void> {
    try {
      const response = await fetch(`/api/csa/${encodeURIComponent(slug)}/plans`)

      if (response.ok)
        page.plans.set((await response.json().catch(() => ({ data: [] }))).data ?? [])
    }
    catch {}
  }

  async function joinShare(): Promise<void> {
    const draft = page.share()
    if (draft.busy || !draft.plan?.id)
      return

    page.share.set({ ...draft, busy: true, error: '', unavailable: false })
    try {
      let deliveryAddressToken: string | undefined
      if (draft.fulfilment === 'delivery') {
        const confirmation = await confirmShareAddress(slug, { line: draft.address, city: draft.city, postalCode: draft.postalCode })
        if (!confirmation.token) {
          setShare('error', confirmation.error)
          return
        }
        deliveryAddressToken = confirmation.token
      }
      const response = await send('/api/csa/join', {
        planId: draft.plan.id,
        name: draft.name || 'Guest',
        fulfilment: draft.fulfilment,
        deliveryAddressToken,
      })
      const payload = await response.json()
      if (response.ok && typeof payload.data?.checkoutUrl === 'string') {
        location.assign(payload.data.checkoutUrl)
        return
      }
      if (response.ok)
        setShare('joined', payload.data)
      else
        setShare('error', payload.message)
    }
    catch {
      setShare('unavailable', true)
    }
    finally {
      setShare('busy', false)
    }
  }

  async function sendClaim(): Promise<void> {
    const draft = page.claim()
    if (draft.busy)
      return

    page.claim.set({ ...draft, busy: true, error: '' })
    try {
      const response = await send(`/api/businesses/${slug}/claim`, {
        name: draft.name,
        email: draft.email,
        phone: draft.phone || '',
        website: draft.website || '',
        role: draft.role || 'owner',
        intent: draft.intent || 'claim_orders',
        message: draft.message || '',
      })

      const body = await response.json().catch(() => ({}))
      if (!response.ok) {
        page.claim.set({ ...page.claim(), busy: false, error: body?.message || say('common.error', 'Something went wrong.') })
        return
      }

      page.claim.set({
        ...page.claim(),
        busy: false,
        error: '',
        sent: true,
        referenceCode: String(body?.data?.referenceCode || ''),
        verificationSent: Boolean(body?.data?.verificationSent),
      })
    }
    catch {
      page.claim.set({ ...page.claim(), busy: false, error: say('common.error', 'Something went wrong.') })
    }
  }

  function load(): Promise<void> {
    loadSaved()
    loadPlans()
    return loadReviews()
  }

  return {
    setComposer,
    setShare,
    setClaim,
    toggleSave,
    postReview,
    vote,
    loadReviews,
    loadMoreReviews,
    searchReviews,
    joinShare,
    sendClaim,
    load,
  }
}

/**
 * The map.
 *
 * The map library owns its DOM. The route supplies the public coordinates.
 */
export async function placeMap(element: HTMLElement | null, point: any): Promise<(() => void) | null> {
  if (!element || !Number.isFinite(point?.lat) || !Number.isFinite(point?.lng))
    return null

  const { divIcon, Marker, pinIcon, TsMap, vectorTileLayer } = await import('ts-maps')
  if (!element.isConnected)
    return null

  /*
   * Set up like the discover map, because it is the same map.
   *
   * It had the library's defaults - a blue teardrop and its own zoom buttons -
   * next to a page using ours everywhere else, and the tiles at full
   * saturation next to the photographs. One pin, one place, no controls: this
   * map answers "where is it", and a reader who wants to move around it has
   * the whole of /discover for that.
   */
  /*
   * A home kitchen is shown as an area rather than a point, and further out.
   *
   * Its coordinates arrive rounded to about a kilometre (see `mapCoordinates`
   * in place-view.ts), so zoom 15 would render that rounding as a confident
   * pin on one particular house - the wrong house, and stated far more
   * precisely than it is known. Zoom 13 puts the whole rounded square on
   * screen, which is the honest reading of the number.
   */
  const map = new TsMap(element, {
    center: [point.lat, point.lng],
    zoom: point.approximate ? 13 : 15,
    zoomControl: false,
    attributionControl: false,
    fadeAnimation: false,
  })

  basemap(vectorTileLayer, map, element)

  /*
   * A pin rather than the dot the results map uses.
   *
   * There, a dot is right: sixty of them, and the shape only has to say which
   * ones take orders. Here there is one marker and it is the answer to the
   * only question the map is asked, so it gets a shape with a point.
   *
   * Anchored at the tip, not the middle. A pin centred on its coordinate is
   * pointing at a spot half its own height further up the street.
   */
  new Marker([point.lat, point.lng], {
    icon: point.approximate
      /*
       * A soft disc, centred on its coordinate rather than anchored at a tip.
       * A pin points; this is the shape for "somewhere in here", and it is
       * roughly the size of the area the rounding leaves at zoom 13.
       */
      ? divIcon({
          className: 'pin-wrap',
          html: '<span class="pin-area"></span>',
          iconSize: [96, 96],
          iconAnchor: [48, 48],
        })
      : pinIcon({ variant: 'pin' }),
  }).addTo(map)

  return () => {
    try {
      map.remove()
    }
    catch {}
  }
}
