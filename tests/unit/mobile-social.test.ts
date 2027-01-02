import type { NativeNode } from '@stacksjs/stx/native/testing'
import { describe, expect, test } from 'bun:test'
import { loadMacosDesktop, validateMacosDesktop } from '@stacksjs/desktop-build'
import { status } from '@stacksjs/stx/native/testing'
import desktop from '../../config/desktop'
import mobile from '../../config/mobile'
import { SESSION_SNAPSHOT } from '../../resources/functions/native-api'
import { expectReadableText } from '../support/native-contrast'
import { createScreenLoader, mountNativeScreen } from '../support/native-screen'

const loadScreen = createScreenLoader()

describe('the native activity feed and profile', () => {
  const origin = 'https://tipami.example.invalid'
  const review = {
    id: 'review-7',
    kind: 'review',
    at: '2026-11-20 09:30:00',
    person: { name: 'Maya Okafor', initials: 'MO', hue: 20, handle: 'maya-okafor-abc123' },
    place: { slug: 'fog-and-filter', name: 'Fog & Filter', type: 'cafe', cuisine: 'Coffee', city: 'Santa Monica', hue: 1, hueEnd: 39, icon: 'coffee-01', photo: '', photoSrcset: '', photoBlur: '' },
    rating: 4,
    excerpt: 'A flat white that tastes of coffee.',
    truncated: false,
    verified: false,
    photos: [],
    helpfulCount: 0,
    list: null,
  }
  const profile = {
    handle: 'maya-okafor-abc123',
    name: 'Maya Okafor',
    initials: 'MO',
    hue: 20,
    bio: 'Eats late.',
    city: 'Santa Monica',
    joinedAt: '2026-03-02 10:00:00',
    isPublic: true,
    showsSaved: false,
    isMe: false,
    isFollowing: false,
    counts: { reviews: 1, photos: 0, followers: 3, following: 0, lists: 0 },
    ratings: [0, 1, 0, 0, 0],
    lists: [],
    saved: [],
  }

  /**
   * The pressable on screen whose own text children include `label`. A button
   * is hidden by the wrapper around it, so "on screen" is asked of every
   * ancestor and not only of the pressable.
   */
  function pressableWith(screen: ReturnType<typeof mountNativeScreen>, label: string) {
    const parents = new Map<string, NativeNode>()
    for (const parent of screen.all()) {
      for (const child of parent.children) {
        if (typeof child !== 'string')
          parents.set(child.id, parent)
      }
    }
    const shown = (node: NativeNode | undefined): boolean => !node || (node.style.display !== 'none' && shown(parents.get(node.id)))
    return screen.ofType('Pressable').find(node => shown(node)
      && node.children.some(child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label)))
  }

  test('Home opens regional shortcuts, recommendations and nearby places', async () => {
    const code = await loadScreen('Home')
    const screen = mountNativeScreen(code, 'Home', {
      appURL: origin,
      apiBase: origin,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === `tipami.session:${origin}`)
          return 'buyer-fixture'
      },
      api(path) {
        if (path.includes('scope=following'))
          return { data: { items: [review] } }
        if (path.startsWith('/api/businesses?'))
          return { data: [{ slug: 'neighbor', name: 'Neighbor', openState: 'open' }] }
        return { data: [] }
      },
    })
    try {
      const tap = (id: string) => screen.press(screen.byTestID('native-home-' + id)!)
      tap('region')
      await screen.waitFor(() => Boolean(screen.byTestID('native-home-region-wuppertal')), 'City menu opens')
      tap('region-wuppertal')
      await screen.waitFor(() => screen.requests.some(path => path.includes('region=wuppertal&scope=following')), 'Followed reviews requested')
      await screen.waitFor(() => Boolean(screen.byTestID('native-home-recommendation')), 'Followed review appears')
      expect(screen.texts().some(text => text.includes('Maya Okafor') && text.includes('flat white'))).toBe(true)
      await screen.waitFor(() => Boolean(screen.byTestID('native-home-nearby')), 'Nearby places appear')
      for (const id of ['search', 'carts-btn', 'vegetarian', 'favorites', 'halal', 'locals', 'recommendation', 'nearby', 'category-cafe'])
        tap(id)
      expect(screen.opened).toEqual([
        '/search?region=wuppertal', '/carts', '/discover?region=wuppertal&dietary=vegetarian',
        '/saved', '/discover?region=wuppertal&dietary=halal', '/discover?region=wuppertal&locals=1',
        '/places/fog-and-filter', '/places/neighbor', '/discover?region=wuppertal&type=cafe',
      ])
    }
    finally {
      screen.unmount()
    }
  }, 30000)

  test('Discover applies and clears the Home dietary shortcut', async () => {
    const code = await loadScreen('Discover')
    const screen = mountNativeScreen(code, 'Discover', {
      appURL: origin,
      apiBase: origin,
      params: { dietary: 'halal' },
      api: () => ({ data: [], total: 0 }),
    })
    try {
      await screen.waitFor(() => screen.requests.some(path => path.includes('dietary=halal')), 'Diet is applied')
      screen.press(screen.byTestID('native-discover-diet')!)
      await screen.waitFor(() => screen.requests.some(path => path.includes('/api/businesses?') && !path.includes('dietary=')), 'Diet is cleared')
    }
    finally {
      screen.unmount()
    }
  }, 30000)

  test('Home shows who reviewed where and opens their profile', async () => {
    const code = await loadScreen('Home')
    const screen = mountNativeScreen(code, 'Home', {
      appURL: origin,
      apiBase: origin,
      api(path) {
        if (path.startsWith('/api/activity?'))
          return { data: { items: [review], nextOffset: null } }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Maya Okafor'), 'Home lists the reviewer')
      expect(screen.texts()).toContain('A flat white that tastes of coffee.')
      expect(screen.texts().some(text => text.startsWith('wrote a review for Fog & Filter'))).toBe(true)
      expect(screen.requests.some(request => request.startsWith('GET /api/activity?region=los-angeles'))).toBe(true)

      const entry = screen.all().find(node => node.props.testID === 'native-home-activity')!
      const author = entry.children.find(child => typeof child !== 'string' && child.type === 'Pressable') as NativeNode
      screen.press(author)
      await screen.waitFor(() => screen.opened.length === 1, 'a tap on the reviewer opens their profile')
      expect(screen.opened[0]).toBe('/people/maya-okafor-abc123')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a profile shows the person and their reviews, and following asks a guest to sign in', async () => {
    const code = await loadScreen('Person')
    const screen = mountNativeScreen(code, 'Person', {
      appURL: origin,
      apiBase: origin,
      params: { handle: 'maya-okafor-abc123' },
      api(path, request) {
        expect(path).toStartWith('/api/people/maya-okafor-abc123')
        // Nobody is signed in: the profile is read as nobody.
        expect(request.headers?.['X-Visitor']).toBeUndefined()
        return { data: { profile, timeline: { items: [review], nextOffset: null } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Maya Okafor'), 'the profile names the person')
      expect(screen.texts()).toContain('Eats late.')
      expect(screen.texts()).toContain('Fog & Filter')
      expect(screen.texts()).toContain('A flat white that tastes of coffee.')

      const follow = pressableWith(screen, 'Follow')
      expect(follow).toBeDefined()
      screen.press(follow!)
      await screen.waitFor(() => screen.opened.length === 1, 'a guest who taps Follow is taken to sign in')
      expect(screen.opened[0]).toBe('/account')
      expect(screen.requests.some(request => request.includes('/follow'))).toBe(false)
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a profile that is closed or missing says so', async () => {
    const code = await loadScreen('Person')
    const screen = mountNativeScreen(code, 'Person', {
      appURL: origin,
      apiBase: origin,
      params: { handle: 'nobody-000000' },
      api: () => status(404, { message: 'Nobody here by that name.' }),
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Nobody here by that name'), 'the screen says there is nobody here')
      expect(pressableWith(screen, 'Follow')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 75_000)
})

describe('the native community and own profile', () => {
  const origin = 'https://tipami.example.invalid'
  const sessionKey = `tipami.session:${origin}`
  const question = {
    id: 3,
    body: 'Do I need to book for a Friday night?',
    at: '2026-11-20 09:30:00',
    person: { name: 'Sam Whitlock', initials: 'SW', hue: 10, handle: 'sam-whitlock-abc123' },
    mine: false,
    answerCount: 1,
    answers: [{ id: 9, body: 'Book if you can, the bar is for walk-ins.', at: '2026-11-21 09:30:00', fromBusiness: true, mine: false, person: { name: 'Pia Marchetti', initials: 'PM', hue: 30, handle: null } }],
  }

  function placeApi(posted: Array<{ path: string, body: unknown }>) {
    return (path: string, request: { method?: string, body?: unknown }) => {
      if (path.endsWith('/questions?limit=5'))
        return { data: { questions: [question], total: 1, nextOffset: null } }
      if (path.endsWith('/questions') && String(request.method).toUpperCase() === 'POST') {
        posted.push({ path, body: typeof request.body === 'string' ? JSON.parse(request.body) : request.body })
        return { data: { id: 4 } }
      }
      if (path === '/api/saved')
        return { data: [] }
      if (path.endsWith('/menu'))
        return { data: { business: { currency: 'usd', offersPickup: true }, sections: [] } }
      if (path.includes('/reviews?'))
        return { data: { reviews: [] } }
      if (path.endsWith('/plans'))
        return { data: [] }
      return { data: { business: { name: 'Nonna Pia', slug: 'nonna-pia', is_partner: true } } }
    }
  }

  test('a place shows its questions and the business answer, and a guest is asked to sign in', async () => {
    const posted: Array<{ path: string, body: unknown }> = []
    const screen = mountNativeScreen(await loadScreen('Place'), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      secureStorage: { 'tipami.visitor': 'communityguestfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api: placeApi(posted) as never,
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Do I need to book for a Friday night?'), 'the question is shown')
      const communityLink = screen.byTestID('native-place-community-link')!
      const scrollTarget = () => screen.byTestID('native-place-scroll')?.props.scrollTarget
      expect(communityLink.props.accessibilityLabel).toBe('Ask the community')
      expect(scrollTarget()).toBeNull()
      screen.press(communityLink)
      await screen.waitFor(() => Boolean(scrollTarget()), 'the Community button scrolls to the discussion')
      expect(scrollTarget()).toEqual({ id: 'native-place-community', key: 1, animated: false })
      screen.press(communityLink)
      await screen.waitFor(() => (scrollTarget() as { key?: number })?.key === 2, 'the Community button can scroll to the same section again')
      expect(screen.texts()).toContain('Book if you can, the bar is for walk-ins.')
      expect(screen.texts()).toContain('From the business')
      expect(screen.texts()).toContain('Sign in to ask a question')
      screen.press(screen.byTestID('native-community-sign-in')!)
      await screen.waitFor(() => screen.opened.length === 1, 'a guest is taken to sign in')
      expect(screen.opened[0]).toBe('/account')
      expect(posted).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('your own profile can be edited on the phone', async () => {
    const saved: unknown[] = []
    const mine = {
      handle: 'maya-okafor-abc123', name: 'Maya Okafor', initials: 'MO', hue: 20, bio: 'Eats late.', city: 'Santa Monica',
      joinedAt: '2026-03-02 10:00:00', isPublic: true, showsSaved: false, isMe: true, isFollowing: false,
      counts: { reviews: 0, photos: 0, followers: 0, following: 0, lists: 0 }, ratings: [0, 0, 0, 0, 0], lists: [], saved: [], photos: [], following: [], followers: [],
    }
    const code = await loadScreen('Person')
    const screen = mountNativeScreen(code, 'Person', {
      appURL: origin,
      apiBase: origin,
      params: { handle: 'maya-okafor-abc123' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'own-profile-token', 'tipami.visitor': 'ownprofilefixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path === '/api/profile' && String(request.method).toUpperCase() === 'POST') {
          saved.push(typeof request.body === 'string' ? JSON.parse(request.body) : request.body)
          return { data: { ...mine, city: 'Venice' } }
        }
        return { data: { profile: mine, timeline: { items: [], nextOffset: null } } }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-person-edit')) && screen.byTestID('native-person-edit')!.style.display !== 'none', 'your own profile offers editing')
      expect(screen.byTestID('native-person-follow')?.style.display ?? 'none').toBe('none')
      screen.press(screen.byTestID('native-person-edit')!)
      await screen.settle()
      screen.type(screen.byTestID('native-person-city')!, 'Venice')
      screen.press(screen.byTestID('native-person-shows-saved')!)
      await screen.settle()
      screen.press(screen.byTestID('native-person-save')!)
      await screen.waitFor(() => saved.length === 1, 'the profile is saved')
      expect(saved[0]).toEqual({ bio: 'Eats late.', city: 'Venice', isPublic: true, showsSaved: true })
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a place shows its popular dishes, what it offers, and reviews that can be sorted and searched', async () => {
    const dish = (id: number, name: string, popular = false) => ({ id, name, description: '', priceCents: 1200, prepMinutes: 10, availableAtMenuTime: true, timed: false, popular, allergens: [], iconClass: '', photo: '', photoSrcset: '', photoBlur: '', groups: [] })
    const review = (id: number, rating: number, title: string) => ({ id, rating, title, body: '', authorName: 'Guest', authorHandle: null, helpfulCount: 0, photos: [] })
    const allReviews = [review(11, 3, 'Fine'), review(12, 5, 'Great pasta'), review(13, 1, 'Cold'), review(14, 4, 'Good')]
    const reviewStats = { average: 3.3, count: 4, distribution: [1, 0, 1, 1, 1] }
    const requestedReviews: string[] = []
    const pendingReviews = Promise.withResolvers<{ data: { reviews: ReturnType<typeof review>[], stats?: typeof reviewStats } }>()
    const pendingPlans = Promise.withResolvers<{ data: unknown[] }>()
    let readingBasket = false
    const pendingBasket = Promise.withResolvers<null>()
    const pendingSaved = Promise.withResolvers<{ data: { slug: string }[] }>()
    const screen = mountNativeScreen(await loadScreen('Place'), 'Place', {
      appURL: origin,
      apiBase: origin,
      // Hold secure storage through the first menu render using the STX
      // bridge's production deadline. The test host defaults to 100 ms.
      capabilityTimeoutMs: 30_000,
      params: { slug: 'nonna-pia' },
      secureStorage: { 'tipami.visitor': 'placedetailsfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && String(args[0]).startsWith('tipami.checkout:')) {
          readingBasket = true
          return pendingBasket.promise
        }
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path: string) {
        if (path.includes('/questions'))
          return { data: { questions: [], total: 0, nextOffset: null } }
        if (path === '/api/saved')
          return pendingSaved.promise
        if (path.endsWith('/menu')) {
          return { data: {
            business: { currency: 'usd', offersPickup: true, offersDelivery: false, offersDineIn: true },
            sections: [{ name: 'Pasta', items: [dish(1, 'Ragu'), dish(2, 'Cacio e Pepe', true), dish(3, 'Vongole')] }],
          } }
        }
        if (path.includes('/reviews?')) {
          // The server sorts and searches; the first, plain page is held back.
          const query = new URL(path, origin).searchParams
          requestedReviews.push(`${query.get('sort')}|${query.get('q') ?? ''}`)
          if (query.get('sort') === 'newest' && !query.get('q'))
            return pendingReviews.promise
          const needle = (query.get('q') ?? '').toLowerCase()
          const found = allReviews.filter(entry => entry.title.toLowerCase().includes(needle))
          if (query.get('sort') === 'highest')
            found.sort((a, b) => b.rating - a.rating)
          return { data: { reviews: found, stats: reviewStats, pagination: { current_page: 1, per_page: 10, has_more_pages: false } } }
        }
        if (path.endsWith('/plans'))
          return pendingPlans.promise
        return { data: {
          business: { name: 'Nonna Pia', slug: 'nonna-pia', is_partner: 1, offers_pickup: 1, offers_delivery: 0, offers_dine_in: 1 },
          acceptsWaitlist: true,
          loyaltyProgram: null,
          topDishes: [{ productId: 3 }],
          menu: [{ section: 'Pasta', items: [{ dietaryTags: ['vegetarian'] }] }],
        } }
      },
    })
    try {
      await screen.waitFor(() => readingBasket && screen.texts().includes('Nonna Pia') && screen.texts().includes('Ragu'), 'the restaurant and menu appear with optional requests pending')
      expect(screen.texts()).not.toContain('Great pasta')
      expect(screen.byTestID('native-menu-item-action-1')?.props.disabled).toBe(true)
      pendingBasket.resolve(null)
      await screen.waitFor(() => screen.byTestID('native-menu-item-action-1')?.props.disabled === false,
        'ordering starts once the basket is ready, even while favorites are pending')
      pendingSaved.resolve({ data: [{ slug: 'nonna-pia' }] })
      await screen.waitFor(() => screen.texts().includes('Saved') && screen.byTestID('native-menu-item-action-1')?.props.disabled === false,
        'the current buyer can start ordering while plans and reviews are still pending')
      pendingPlans.resolve({ data: [{ id: 8, name: 'Weekly harvest box', priceCents: 2500, cadence: 'weekly' }] })
      await screen.waitFor(() => screen.texts().includes('Weekly harvest box'), 'farm shares appear when their response arrives')
      pendingReviews.resolve({ data: { reviews: allReviews, stats: reviewStats } })
      screen.press(screen.byTestID('native-place-tab-about-button')!)
      await screen.waitFor(() => screen.texts().includes('Great pasta'), 'the reviews are shown')
      // Most ordered first, then what the menu marks popular; nothing padded in.
      expect(screen.byTestID('native-place-popular-3')).toBeTruthy()
      expect(screen.byTestID('native-place-popular-2')).toBeTruthy()
      expect(screen.byTestID('native-place-popular-1')).toBeFalsy()

      const facts = screen.byTestID('native-place-facts')!
      const labels = (node: any): string[] => [node.props?.accessibilityLabel, ...(node.children ?? []).flatMap(labels)].filter(Boolean)
      expect(labels(facts)).toEqual(expect.arrayContaining(['Delivery, No', 'Pickup, Yes', 'Waitlist, Yes', 'Loyalty card, No', 'Vegetarian dishes, Yes', 'Vegan dishes, No']))

      // texts() lists nodes as they were made; the order on screen is the tree's.
      const inTreeOrder = (node: any): string[] => (node?.children ?? []).flatMap((child: any) => typeof child === 'string' ? [child] : inTreeOrder(child))
      const order = () => inTreeOrder(screen.byTestID('native-place-reviews')).filter(text => ['Fine', 'Great pasta', 'Cold', 'Good'].includes(text))
      expect(order()).toEqual(['Fine', 'Great pasta', 'Cold', 'Good'])
      // Nobody has voted, so there is no "most helpful" to sort by.
      expect(screen.byTestID('native-place-review-sort-helpful')).toBeFalsy()
      screen.press(screen.byTestID('native-place-review-sort-highest')!)
      await screen.waitFor(() => order()[0] === 'Great pasta', 'the reviews are sorted by rating')
      expect(order()).toEqual(['Great pasta', 'Good', 'Fine', 'Cold'])
      screen.type(screen.byTestID('native-place-review-search')!, 'cold')
      await screen.waitFor(() => order().length === 1, 'the reviews are searched')
      expect(order()).toEqual(['Cold'])
      // Sorting and searching are asked of the server, which holds every page.
      expect(requestedReviews).toEqual(expect.arrayContaining(['highest|', 'highest|cold']))
    }
    finally {
      pendingBasket.resolve(null)
      pendingSaved.resolve({ data: [] })
      pendingPlans.resolve({ data: [] })
      pendingReviews.resolve({ data: { reviews: [] } })
      screen.unmount()
    }
  }, 75_000)

  test('a place\'s reviews can be voted helpful, reported, and added to', async () => {
    const review = (id: number, extra: Record<string, unknown> = {}) => ({ id, rating: 4, title: `Review ${id}`, body: '', authorName: 'Guest', authorHandle: null, helpfulCount: 0, photos: [], tagLabels: [], dishes: '', ownerResponse: '', votedByMe: false, mine: false, ...extra })
    let list = [
      review(21, { helpfulCount: 2, tagLabels: ['Hot food'], dishes: 'Ragu', ownerResponse: 'Thank you for coming.' }),
      review(22),
    ]
    const posted: any[] = []
    const flagged: any[] = []
    const parse = (body: unknown) => typeof body === 'string' ? JSON.parse(body) : body
    const sessionKey = `tipami.session:${origin}`
    const screen = mountNativeScreen(await loadScreen('Place'), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      secureStorage: { 'tipami.visitor': 'placereviewsfixture', [sessionKey]: 'reviewer-token' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path: string, init) {
        const method = (init?.method ?? 'GET').toUpperCase()
        if (path.includes('/questions'))
          return { data: { questions: [], total: 0, nextOffset: null } }
        if (path === '/api/saved')
          return { data: [] }
        if (path === '/api/reviews/22/helpful' && method === 'POST')
          return { data: { voted: true, helpfulCount: 1 } }
        if (path === '/api/reviews/21/flag' && method === 'POST') {
          flagged.push(parse(init.body))
          return { data: { ok: true } }
        }
        if (path.endsWith('/reviews') && method === 'POST') {
          posted.push(parse(init.body))
          list = [review(23, { title: 'Mine now', mine: true }), ...list]
          return { data: { reviewId: 23, verified: false } }
        }
        if (path.includes('/reviews?page=2'))
          return { data: { reviews: [review(20, { title: 'An older visit' })], pagination: { current_page: 2, per_page: 10, has_more_pages: false } } }
        if (path.includes('/reviews?'))
          return { data: { pagination: { current_page: 1, per_page: 10, has_more_pages: true }, wroteOne: list.some(entry => entry.mine), reviews: list, stats: { average: 4, count: list.length, distribution: [0, 0, 0, list.length, 0] }, canReview: true, ratePath: null } }
        if (path.endsWith('/menu'))
          return { data: { business: { currency: 'usd', offersPickup: true }, sections: [] } }
        if (path.endsWith('/plans'))
          return { data: [] }
        return { data: { business: { name: 'Nonna Pia', slug: 'nonna-pia', is_partner: 1 } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Review 21'), 'the reviews are shown')
      expect(screen.byTestID('native-place-rating-chart')).toBeTruthy()
      expect(screen.texts()).not.toContain('An older visit')
      screen.press(screen.byTestID('native-place-reviews-more')!)
      await screen.waitFor(() => screen.texts().includes('An older visit'), 'the next page is added below')
      expect(screen.texts()).toContain('Review 22')
      expect(screen.texts()).toEqual(expect.arrayContaining(['4 average from 2', 'Hot food', 'Ordered: Ragu', 'Response from the owner', 'Thank you for coming.', '2 found this helpful']))

      screen.press(screen.byTestID('native-place-review-helpful-22')!)
      await screen.waitFor(() => screen.texts().includes('You found this helpful'), 'the vote is shown')
      expect(screen.texts()).toContain('1 found this helpful')

      screen.press(screen.byTestID('native-place-review-report-21')!)
      await screen.settle()
      screen.press(screen.byTestID('native-place-review-report-reason-fake')!)
      await screen.settle()
      screen.press(screen.byTestID('native-place-review-report-submit-21')!)
      await screen.waitFor(() => flagged.length === 1, 'the report is sent')
      expect(flagged[0]).toEqual({ reason: 'fake', details: '' })
      await screen.waitFor(() => screen.texts().includes('Report sent to Marketplace operations.'), 'the report is confirmed')

      expect(screen.byTestID('native-place-review-composer')).toBeTruthy()
      screen.press(screen.byTestID('native-place-review-star-5')!)
      screen.type(screen.byTestID('native-place-review-title')!, 'Mine now')
      await screen.settle()
      screen.press(screen.byTestID('native-place-review-post')!)
      await screen.waitFor(() => posted.length === 1, 'the review is posted')
      expect(posted[0]).toMatchObject({ rating: 5, title: 'Mine now' })
      await screen.waitFor(() => screen.texts().includes('You have reviewed this place. One each.'), 'one review each')
      expect(screen.texts()).toContain('Your review')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a profile lists who they follow and who follows them, each a way to that person', async () => {
    const someone = {
      handle: 'priya-natarajan-abc123', name: 'Priya Natarajan', initials: 'PN', hue: 40, bio: '', city: 'Los Angeles',
      joinedAt: '2026-03-02 10:00:00', isPublic: true, showsSaved: false, isMe: false, isFollowing: false,
      counts: { reviews: 0, photos: 0, followers: 1, following: 1, lists: 0 }, ratings: [0, 0, 0, 0, 0], lists: [], saved: [], photos: [],
      following: [{ name: 'Maya Okafor', initials: 'MO', hue: 20, handle: 'maya-okafor-abc123' }],
      followers: [{ name: 'Sam Whitlock', initials: 'SW', hue: 10, handle: 'sam-whitlock-abc123' }],
    }
    const code = await loadScreen('Person')
    const screen = mountNativeScreen(code, 'Person', {
      appURL: origin,
      apiBase: origin,
      params: { handle: someone.handle },
      secureStorage: { 'tipami.visitor': 'followlistsfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api: () => ({ data: { profile: someone, timeline: { items: [], nextOffset: null } } }),
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Sam Whitlock'), 'the follow lists are shown')
      expect(screen.texts()).toContain('Maya Okafor')
      screen.press(screen.byTestID('native-person-follower-row')!)
      await screen.waitFor(() => screen.opened.length === 1, 'a follower opens their profile')
      expect(screen.opened[0]).toBe('/people/sam-whitlock-abc123')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a signed-in visitor asks a question', async () => {
    const posted: Array<{ path: string, body: unknown }> = []
    const screen = mountNativeScreen(await loadScreen('Place'), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'community-member-token', 'tipami.visitor': 'communitymemberfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api: placeApi(posted) as never,
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-community-ask-input')) && screen.byTestID('native-community-ask-input')!.style.display !== 'none', 'the question box is shown')
      screen.type(screen.byTestID('native-community-ask-input')!, 'Is there a high chair for a toddler?')
      // The button is enabled by what was typed, a render later.
      await screen.settle()
      screen.press(screen.byTestID('native-community-ask')!)
      await screen.waitFor(() => posted.length === 1, 'the question is sent')
      expect(posted[0]).toEqual({ path: '/api/businesses/nonna-pia/questions', body: { body: 'Is there a high chair for a toddler?' } })
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  for (const [locale, label, confirmation, badge, colorScheme] of [
    ['de', 'Frage zurückziehen', 'Frage zurückgezogen', 'Vom Betrieb', 'light'],
    ['nl', 'Vraag intrekken', 'Vraag ingetrokken', 'Van de zaak', 'dark'],
  ] as const) {
    test(`confirms a withdrawn question and keeps the next question in ${locale}`, async () => {
      const fallback = placeApi([])
      const mine = { ...question, id: 5, mine: true, body: 'Is there a lift?', answers: [], answerCount: 0 }
      const screen = mountNativeScreen(await loadScreen('Place'), 'Place', {
        appURL: origin,
        colorScheme,
        apiBase: origin,
        params: { slug: 'nonna-pia' },
        snapshots: { 'tipami-language': locale },
        sessionTokenKey: sessionKey,
        secureStorage: { [sessionKey]: 'community-member-token', 'tipami.visitor': 'communitymemberfixture' },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get')
            return screen.secureStorage[String(args[0])] ?? null
        },
        api(path, request) {
          if (path.endsWith('/questions?limit=5'))
            return { data: { questions: [mine, question], total: 2, nextOffset: null } }
          if (path === '/api/questions/5/withdraw')
            return { data: { ok: true } }
          return fallback(path, request)
        },
      })
      try {
        const button = () => screen.byTestID('native-community-remove-question-5')
        await screen.waitFor(() => button()?.props.disabled === false, 'the buyer can withdraw their question')
        expect(button()?.props.accessibilityLabel).toBe(label)
        screen.press(button()!)
        await screen.waitFor(() => screen.texts().includes(confirmation), 'the buyer sees confirmation in their selected language')
        expect(screen.texts()).not.toContain(mine.body)
        expect(screen.texts()).toContain(question.body)
        const merchant = screen.all().find(node => node.type === 'Text' && node.children.includes(badge))!
        expectReadableText(screen.all(), merchant, badge)
        expect(button()).toBeFalsy()
        expect(screen.requests.filter(request => request.endsWith('/withdraw'))).toEqual(['POST /api/questions/5/withdraw'])
      }
      finally {
        screen.unmount()
      }
    }, 75_000)
  }

  test('reply drafts stay with their question and buyer when the composer moves', async () => {
    const fallback = placeApi([])
    const published = Promise.withResolvers<{ data: { id: number } }>()
    const second = { ...question, id: 8, body: 'Is there a patio?' }
    const screen = mountNativeScreen(await loadScreen('Place'), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'communitymemberfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/questions?limit=5'))
          return { data: { questions: [question, second], total: 2, nextOffset: null } }
        if (path === '/api/questions/8/answers' && request.method === 'POST')
          return published.promise
        if (path.startsWith('/api/questions/8/answers?'))
          return { data: [{ ...question.answers[0], id: 98, body: 'The patio is covered.' }] }
        return fallback(path, request)
      },
    })
    const toggle = (id: number) => screen.press(screen.byTestID(`native-community-answer-${id}`)!)
    const input = (id: number) => screen.byTestID(`native-community-reply-input-${id}`)
    const target = () => screen.byTestID('native-place-scroll')?.props.scrollTarget
    try {
      await screen.waitFor(() => screen.texts().includes(second.body), 'both questions appear')
      toggle(3)
      await screen.waitFor(() => Boolean(input(3)), 'the first editor opens')
      screen.type(input(3)!, 'Book a table on Fridays.')
      await screen.settle()
      toggle(8)
      await screen.waitFor(() => Boolean(input(8)), 'the second editor opens')
      expect(input(8)?.props.value).toBe('')
      expect(input(3)).toBeFalsy()
      screen.type(input(8)!, 'The patio is covered.')
      await screen.settle()
      toggle(3)
      await screen.waitFor(() => Boolean(input(3)), 'the first editor reopens')
      expect(input(3)?.props.value).toBe('Book a table on Fridays.')
      expect(target()).toEqual({ id: 'native-community-reply-input-3', key: 3, animated: false })
      toggle(3)
      await screen.waitFor(() => !input(3), 'close hides the editor')
      expect(target()).toBeNull()
      toggle(8)
      await screen.waitFor(() => Boolean(input(8)), 'the second draft reopens')
      expect(input(8)?.props.value).toBe('The patio is covered.')
      expect(screen.requests.filter(path => path.startsWith('POST '))).toEqual([])
      screen.press(screen.byTestID('native-community-reply-submit-8')!)
      await screen.waitFor(() => screen.requests.includes('POST /api/questions/8/answers'), 'the second reply is sending')
      toggle(3)
      await screen.waitFor(() => Boolean(input(3)), 'the first editor stays available')
      published.resolve({ data: { id: 98 } })
      await screen.waitFor(() => screen.texts().includes('The patio is covered.'), 'the second reply appears')
      expect(input(3)?.props.value).toBe('Book a table on Fridays.')
      toggle(8)
      await screen.waitFor(() => Boolean(input(8)), 'a published draft is cleared')
      expect(input(8)?.props.value).toBe('')
      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => !input(8) && screen.texts().includes(second.body), 'questions reload for a new buyer')
      toggle(3)
      await screen.waitFor(() => Boolean(input(3)), 'new buyer opens an editor')
      expect(input(3)?.props.value).toBe('')
      expect(screen.requests.filter(path => path.startsWith('POST '))).toEqual(['POST /api/questions/8/answers'])
    }
    finally {
      published.resolve({ data: { id: 98 } })
      screen.unmount()
    }
  }, 75_000)

  test('pages questions and replies, then refreshes the open thread after withdrawal', async () => {
    const fallback = placeApi([])
    const removal = Promise.withResolvers<void>()
    let attempts = 0
    const later = { ...question, id: 12, body: 'Is there a quieter room?', mine: true, answerCount: 0, answers: [] }
    let replies = Array.from({ length: 22 }, (_, index) => ({
      ...question.answers[0]!,
      id: 30 + index,
      body: `Reply number ${index + 1}`,
      fromBusiness: index === 0,
      mine: index === 1 || index === 3,
    }))
    const screen = mountNativeScreen(await loadScreen('Place'), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'community-member-token', 'tipami.visitor': 'communitymemberfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        const url = new URL(path, origin)
        if (url.pathname === '/api/businesses/nonna-pia/questions') {
          if (url.searchParams.get('offset') === '5')
            return { data: { questions: [later], total: 6, nextOffset: null } }
          return { data: { questions: [{ ...question, answerCount: replies.length, answers: replies.slice(0, 3) }], total: 6, nextOffset: 5 } }
        }
        if (url.pathname === '/api/questions/3/answers') {
          if (request.method === 'POST') {
            const payload = typeof request.body === 'string' ? JSON.parse(request.body) : request.body
            replies.push({ ...replies[0]!, id: 70, body: payload.body, fromBusiness: false, mine: true })
            return { data: { id: 70, fromBusiness: false } }
          }
          const offset = Number(url.searchParams.get('offset'))
          return { data: replies.slice(offset, offset + Number(url.searchParams.get('limit'))) }
        }
        if (path === '/api/answers/33/withdraw') {
          replies = replies.filter(reply => reply.id !== 33)
          return { data: { ok: true } }
        }
        if (path === '/api/questions/12/withdraw') {
          attempts++
          if (attempts === 1)
            return removal.promise.then(() => status(503, {}))
          return { data: { ok: true } }
        }
        return fallback(path, request)
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('See all 22 answers'), 'the expansion control is shown')
      expect(screen.texts()).not.toContain('Reply number 4')
      screen.press(screen.byTestID('native-community-more-questions')!)
      await screen.waitFor(() => screen.texts().includes(later.body), 'older questions are appended')
      screen.press(screen.byTestID('native-community-thread-3')!)
      await screen.waitFor(() => screen.texts().includes('Reply number 4'), 'the thread is expanded')
      expect(screen.texts()).toContain('From the business')
      expect(screen.byTestID('native-community-remove-reply-30')?.style.display ?? 'none').toBe('none')
      screen.press(screen.byTestID('native-community-more-replies-3')!)
      await screen.waitFor(() => screen.texts().includes('Reply number 22'), 'the second reply page is shown')
      screen.press(screen.byTestID('native-community-remove-reply-33')!)
      await screen.waitFor(() => !screen.texts().includes('Reply number 4') && screen.texts().includes('Show fewer'), 'the removed reply disappears from the open thread')
      await screen.settle()
      const takeDown = () => screen.byTestID('native-community-remove-question-12')!
      expect(takeDown().props.disabled).toBe(false)
      screen.press(takeDown())
      await screen.waitFor(() => attempts === 1 && takeDown().props.disabled === true, 'a single withdrawal is pending')
      expect(screen.texts()).toContain('Taking down…')
      expect(screen.texts()).toContain(later.body)
      expect(screen.texts()).not.toContain('Question taken down')
      removal.resolve()
      await screen.waitFor(() => screen.texts().includes('Could not take this down. Try again.'), 'a failed withdrawal leaves the question available')
      expect(screen.texts()).toContain(later.body)
      expect(takeDown().props.disabled).toBe(false)
      expect(screen.texts()).not.toContain('Question taken down')
      screen.press(takeDown())
      await screen.waitFor(() => !screen.texts().includes(later.body) && screen.texts().includes('Question taken down'), 'the buyer sees confirmation only after withdrawal')
      expect(attempts).toBe(2)
      expect(screen.requests).toContain('POST /api/answers/33/withdraw')
      expect(screen.requests).toContain('POST /api/questions/12/withdraw')
      await screen.settle()
      screen.press(screen.byTestID('native-community-answer-3')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-community-reply-input-3')), 'the reply composer mounts')
      screen.type(screen.byTestID('native-community-reply-input-3')!, 'Thanks, we will book ahead.')
      await screen.settle()
      screen.press(screen.byTestID('native-community-reply-submit-3')!)
      await screen.waitFor(() => !screen.byTestID('native-community-reply-input-3'), 'posting unmounts the focused reply composer')
      expect(screen.requests).toContain('POST /api/questions/3/answers')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)
})

describe('unified Craft desktop and native social screens', () => {
  const origin = 'https://tipami.example.invalid'

  test('macOS desktop config shares the exact same Craft native screens and app entry as mobile', async () => {
    const resolved = await loadMacosDesktop(process.cwd(), mobile.ios.version)
    expect(resolved).not.toBeNull()
    expect(validateMacosDesktop(resolved!)).toEqual([])
    expect(resolved!.nativeScreensDir).toBe('resources/native')
    expect([...resolved!.nativeScreens].sort()).toEqual([...new Set(Object.values(mobile.ios.nativeScreens!)), 'Settings'].sort())
    expect(desktop.macos.nativeApp).toBe(mobile.ios.nativeApp)
    expect(desktop.macos.version).toBe(mobile.ios.version)
    expect(desktop.macos.icon).toBe(mobile.ios.appIcon)
    expect(mobile.ios.nativeScreens).toMatchObject({
      '/community': 'Community',
      '/lists/:slug': 'List',
    })
  })

  test('Community screen shows local tasters, curated lists, and switches between Everyone and Following', async () => {
    const code = await loadScreen('Community')
    const screen = mountNativeScreen(code, 'Community', {
      appURL: origin,
      apiBase: origin,
      api(path) {
        if (path.startsWith('/api/social/people')) {
          return {
            data: [{
              handle: 'maya-okafor-abc123',
              name: 'Maya Okafor',
              initials: 'MO',
              hue: 18,
              city: 'Santa Monica',
              bio: 'Eats late, mostly noodles.',
              counts: { reviews: 3, photos: 4, lists: 1, followers: 2 },
              isFollowing: false,
              isMe: false,
            }],
          }
        }
        if (path.startsWith('/api/social/lists')) {
          return {
            data: [{
              slug: 'late-night-bowls-123456',
              title: 'Late-night bowls',
              description: 'Broth after nine.',
              city: 'Santa Monica',
              itemCount: 3,
              author: { name: 'Maya Okafor', handle: 'maya-okafor-abc123', initials: 'MO', hue: 18 },
              previewPlaces: [],
            }],
          }
        }
        if (path.startsWith('/api/activity') && path.includes('scope=following'))
          return { data: { items: [], nextOffset: null, requiresSignIn: true } }
        if (path.startsWith('/api/activity')) {
          return {
            data: {
              items: [{
                id: 'review-9',
                kind: 'review',
                reviewId: 9,
                at: new Date().toISOString(),
                person: { name: 'Maya Okafor', initials: 'MO', hue: 18, handle: 'maya-okafor-abc123' },
                place: { slug: 'little-bird-ramen', name: 'Little Bird Ramen', type: 'restaurant', cuisine: 'Ramen', city: 'Santa Monica', hue: 20, hueEnd: 35, icon: 'restaurant-01', photo: '', photoSrcset: '', photoBlur: '' },
                rating: 5,
                excerpt: 'Rich chicken paitan.',
                truncated: false,
                verified: true,
                photos: [],
                helpfulCount: 2,
                voted: false,
                list: null,
              }],
              nextOffset: null,
            },
          }
        }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Maya Okafor') && screen.texts().includes('Late-night bowls'), 'tasters and curated lists load')
      expect(screen.texts()).toContain('Rich chicken paitan.')
      screen.press(screen.byTestID('native-community-following')!)
      await screen.waitFor(() => screen.texts().includes('Sign in to see your following feed'), 'guest following tab asks to sign in')
      screen.press(screen.byTestID('native-community-list')!)
      expect(screen.opened).toContain('/lists/late-night-bowls-123456')
      for (const region of ['wuppertal', 'gescher']) {
        screen.press(screen.byTestID(`native-community-region-${region}`)!)
        await screen.waitFor(() => ['/api/activity', '/api/social/people', '/api/social/lists'].every(path =>
          screen.requests.some(request => request.startsWith(`GET ${path}?region=${region}&`))), `the ${region} feed, tasters, and lists load`)
      }
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('List screen shares only after publication and discards an earlier buyer’s update', async () => {
    const code = await loadScreen('List')
    const list = {
      slug: 'secret-spots',
      title: 'Secret spots',
      description: 'Owner-only note',
      city: 'Santa Monica',
      isPublic: false,
      isMine: true,
      items: [],
    }
    const previousUpdate = Promise.withResolvers<{ data: typeof list }>()
    const newRead = Promise.withResolvers<{ data: typeof list }>()
    const updates: boolean[] = []
    const shares: unknown[] = []
    let otherBuyerRead = false
    const screen = mountNativeScreen(code, 'List', {
      appURL: origin,
      apiBase: origin,
      params: { slug: list.slug },
      capabilities: ['share'],
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'first-fixture' },
      native(module, method, args) {
        if (module === 'Share' && method === 'share')
          shares.push(args[0])
      },
      api(path, request) {
        if (path !== `/api/lists/${list.slug}`)
          return { data: null }
        if (request.headers?.Authorization === 'Bearer second-fixture') {
          otherBuyerRead = true
          return newRead.promise
        }
        if (request.method === 'PATCH') {
          const { isPublic } = JSON.parse(String(request.body))
          updates.push(isPublic)
          return isPublic ? { data: { ...list, isPublic } } : previousUpdate.promise
        }
        return { data: list }
      },
    })
    const share = () => screen.byTestID('native-list-share')!
    const publication = () => screen.byTestID('native-list-public')!
    try {
      await screen.waitFor(() => screen.texts().includes(list.description), 'the owner sees their private note')
      expect(share().style.display).toBe('none')
      expect(publication().props.accessibilityState).toEqual({ checked: false })
      screen.press(publication())
      await screen.waitFor(() => publication().props.accessibilityState?.checked === true, 'the save confirms publication')
      expect(share().style.display).not.toBe('none')
      screen.press(share())
      await screen.waitFor(() => shares.length === 1, 'the public link opens the share sheet')
      expect(shares[0]).toEqual({ title: list.title, url: `${origin}/lists/${list.slug}` })

      screen.press(publication())
      await screen.waitFor(() => updates.length === 2, 'the owner’s second save is pending')
      expect(updates).toEqual([true, false])
      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => otherBuyerRead, 'the new buyer’s request is pending')
      expect(screen.texts()).not.toContain(list.description)

      newRead.resolve({ data: { ...list, title: 'Public view', description: '', isPublic: true, isMine: false } })
      await screen.waitFor(() => screen.texts().includes('Public view'), 'the new buyer sees their own response')
      previousUpdate.resolve({ data: list })
      await screen.settle()
      expect(screen.texts()).toContain('Public view')
      expect(screen.texts()).not.toContain(list.description)
      expect(publication().style.display).toBe('none')
    }
    finally {
      previousUpdate.resolve({ data: list })
      newRead.resolve({ data: list })
      screen.unmount()
    }
  }, 75_000)

  test('List screen loads ranked places and opens a place on tap', async () => {
    const code = await loadScreen('List')
    const screen = mountNativeScreen(code, 'List', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'late-night-bowls-123456' },
      api(path) {
        if (path === '/api/lists/late-night-bowls-123456') {
          return {
            data: {
              id: 1,
              uuid: 'list-uuid',
              slug: 'late-night-bowls-123456',
              title: 'Late-night bowls',
              description: 'Broth after nine.',
              city: 'Santa Monica',
              isPublic: true,
              authorUserId: 1,
              authorName: 'Maya Okafor',
              items: [{
                businessId: 4,
                slug: 'little-bird-ramen',
                name: 'Little Bird Ramen',
                cuisine: 'Ramen',
                city: 'Santa Monica',
                ratingAverage: 4.8,
                priceTier: 2,
                note: 'Sit at the counter.',
                recommendedDish: 'Chicken Paitan',
                position: 1,
              }],
            },
          }
        }
        return { data: null }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Late-night bowls') && screen.texts().includes('Little Bird Ramen'), 'curated list renders')
      screen.press(screen.byTestID('native-list-item')!)
      expect(screen.opened).toContain('/places/little-bird-ramen')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)
})
