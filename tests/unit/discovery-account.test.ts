import { expect, test } from 'bun:test'
import { discoveryAccount } from '../../resources/lib/discovery-account'

function buyerView() {
  const data = { saved: [] as string[], follows: [] as string[], preferences: [] as string[], errors: false, notifications: [] as boolean[] }
  return {
    data,
    view: {
      saved(slugs: string[]) { data.saved = slugs },
      proof(proof: object) { data.follows = Object.keys(proof) },
      taste(cuisines: string[], tags: string[]) { data.preferences = [...cuisines, ...tags] },
      failed(failed: boolean) { data.errors = failed },
      changed(saved: boolean) { data.notifications.push(saved) },
    },
  }
}

function fixture(url: string, slug: string) {
  if (url === '/api/saved')
    return Response.json({ data: [{ slug }] })
  if (url === '/api/social/proof')
    return Response.json({ data: { [slug]: { count: 1, tasters: [] } } })
  return Response.json({ data: { favoriteCuisines: [slug], dietaryTags: ['vegan'] } })
}

test('later sign-in owns all badges even when previous profile, follows and saves arrive last', async () => {
  const first = Promise.withResolvers<void>()
  const { data, view } = buyerView()
  let name = 'one'
  const account = discoveryAccount(view, async (url) => {
    const buyer = name
    if (buyer === 'one')
      await first.promise
    return fixture(url, buyer)
  })
  const old = account.refresh(true)
  name = 'two'
  await account.refresh(true)
  first.resolve()
  await old
  expect(data.saved).toEqual(['two'])
  expect(data.preferences).toEqual(['two', 'vegan'])
  expect(data.follows).toEqual(['two'])

  name = 'guest'
  const guest = account.refresh(false)
  expect(data.saved).toEqual([])
  expect(data.follows).toEqual([])
  expect(data.preferences).toEqual([])
  await guest
  expect(data.saved).toEqual(['guest'])
})

test('a late failed save cannot undo the next account’s heart', async () => {
  const posting = Promise.withResolvers<void>()
  const posted = Promise.withResolvers<Response>()
  const { data, view } = buyerView()
  const account = discoveryAccount(view, async url => fixture(url, 'shared'), async () => {
    posting.resolve()
    return posted.promise
  })
  await account.refresh(true)
  const old = account.toggle('shared')
  await posting.promise
  expect(data.saved).toEqual([])
  await account.refresh(true)
  posted.resolve(new Response(null, { status: 503 }))
  await old
  expect(data.saved).toEqual(['shared'])
  expect(data.errors).toBe(false)
  expect(data.notifications).toEqual([])
})
