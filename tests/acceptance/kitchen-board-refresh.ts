import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000 })
const { cdp } = browser
const order = 'article[data-order-id="741"]'
const orderAction = `${order} button.storefront-cta`

try {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const request = window.fetch.bind(window);
      const fixture = { id: 9, slug: 'refresh-fixture', name: 'Fixture Kitchen', currency: 'usd', timeZone: 'America/Los_Angeles' };
      const board = status => Response.json({ data: {
        business: fixture, today: { orders: 1, grossCents: 1200, netCents: 1000 }, completed: [], active: [{
          id: 741, status, orderType: 'PICKUP', items: [{ quantity: 1, name: 'Soup', modifiers: [] }],
          minutesAgo: 2, totalCents: 1200,
        }],
      } });
      const state = { reads: 0, mutations: [], released: false, status: 'PENDING' };
      const hold = new URLSearchParams(location.search).get('hold');
      async function waitForRelease() {
        await new Promise(resolve => { state.release = resolve; });
        state.released = true;
      }
      window.kitchenFixture = state;
      localStorage.setItem('tipami.auth', 'kitchen-board-browser-fixture');
      window.fetch = async (resource, options) => {
        const { pathname } = new URL(resource instanceof Request ? resource.url : resource, location.href);
        if (pathname === '/api/me')
          return Response.json({ data: { user: { id: 9, name: 'Fixture Operator' }, businesses: [fixture], roles: [], permissions: [], surfaces: [] } });
        if (pathname === '/api/merchant/refresh-fixture/board') {
          state.reads++;
          if (state.reads === 2) {
            const response = board('PENDING');
            if (hold === 'body') {
              const json = response.json.bind(response);
              response.json = async () => {
                await waitForRelease();
                return json();
              };
            } else {
              await waitForRelease();
            }
            return response;
          }
          return board(state.status);
        }
        if (pathname === '/api/merchant/orders/741/status') {
          state.status = JSON.parse(options.body).status;
          state.mutations.push(state.status);
          return Response.json({ data: { status: state.status } });
        }
        if (pathname === '/api/businesses/refresh-fixture/reviews')
          return Response.json({ data: { reviews: [] } });
        return request(resource, options);
      };
    })()`,
  })
  const action = () => cdp.evaluate<string | undefined>(`document.querySelector(${JSON.stringify(orderAction)})?.textContent.trim()`)
  for (const hold of ['headers', 'body']) {
    await cdp.send('Page.navigate', { url: `${origin}/kitchen?business=refresh-fixture&hold=${hold}` })
    await waitFor(async () => await action() === 'Start cooking', 20_000, { label: 'the initial kitchen order can start cooking' })
    await waitFor(() => cdp.evaluate('typeof window.kitchenFixture.release === "function"'), 15_000, { label: `a background refresh is held at its ${hold}` })
    await click(cdp, { selector: orderAction, text: 'Start cooking' })
    await waitFor(async () => await action() === 'Ready', 10_000, { label: 'the operator starts cooking and the new state is visible' })
    assert.deepEqual(await cdp.evaluate('window.kitchenFixture.mutations'), ['PROCESSING'])

    await cdp.evaluate('window.kitchenFixture.release()')
    await waitFor(() => cdp.evaluate('window.kitchenFixture.released'), 3000, { label: 'the previous board response arrives' })
    await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    assert.equal(await action(), 'Ready', `A delayed response ${hold} cannot undo the visible order update`)
    await waitFor(() => cdp.evaluate('window.kitchenFixture.reads === 4'), 14_000, { label: 'the current board continues to poll' })
    assert.equal(await action(), 'Ready')
  }
  console.log('The kitchen board keeps the updated order when a delayed poll returns and continues refreshing.')
}
finally {
  await browser.close()
}
