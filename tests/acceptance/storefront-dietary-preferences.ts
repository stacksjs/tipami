import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

const site = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname), 'This test changes preferences only in an isolated demo')
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 })
const section = 'section[aria-labelledby=dietary-profile-heading]'
const chip = (text: string) => ({ selector: `${section} button.dietary-chip`, text })
const pressed = (text: string) => cdp.evaluate(`Array.from(document.querySelectorAll('${section} button.dietary-chip'))
  .find(button => button.textContent.trim() === ${JSON.stringify(text)})?.getAttribute('aria-pressed') === 'true'`)

async function signIn(email: string) {
  for (const [type, value] of [['email', email], ['password', DEMO_PASSWORD]] as const) {
    await click(cdp, `main form input[type=${type}]`)
    await cdp.send('Input.insertText', { text: value })
  }
  await click(cdp, 'main form button[type=submit]')
  try {
    await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${section}'))`), 15_000, { label: 'the signed-in buyer sees Account' })
  }
  catch (error) {
    const signInState = await cdp.evaluate(`({
      responses: performance.getEntriesByType('resource').filter(entry => new URL(entry.name).pathname === '/login')
        .map(entry => entry.responseStatus),
      message: document.querySelector('main form [role=alert]')?.textContent.trim(),
    })`)
    console.error('Account sign-in state', signInState)
    throw error
  }
}

async function profile(preferences?: Record<string, string[]>) {
  return cdp.evaluate<{
    status: number
    data: { dietaryTags: string[], allergenExclusions: string[], favoriteCuisines: string[] }
  }>(`(async () => {
    const token = document.cookie.match(/(?:^|;\\s*)X-CSRF-Token=([^;]+)/)?.[1] || '';
    const response = await fetch('/api/profile', {
      method: ${JSON.stringify(preferences ? 'POST' : 'GET')},
      cache: 'no-store',
      headers: { authorization: 'Bearer ' + localStorage.getItem('tipami.auth'), 'content-type': 'application/json', 'x-csrf-token': decodeURIComponent(token) },
      body: ${JSON.stringify(JSON.stringify(preferences))},
    });
    return { status: response.status, data: (await response.json()).data };
  })()`)
}

try {
  await cdp.send('Page.navigate', { url: site.origin + '/account' })
  await signIn('customer@tipami.test')
  assert.equal((await profile({ dietaryTags: ['vegetarian'], allergenExclusions: ['nuts'], favoriteCuisines: ['ramen'] })).status, 200)

  for (const [language, nuts, ramen] of [['de', 'Nüsse', 'Ramen & japanische Küche'], ['nl', 'Noten', 'Ramen & Japans']] as const) {
    await cdp.send('Page.navigate', { url: site.origin + '/' + language + '/account' })
    await waitFor(async () => await pressed('Vegetarisch') && await pressed(nuts) && await pressed(ramen), 15_000,
      { label: language + ' keeps saved choices selected across languages' })
    const options = await cdp.evaluate<string[]>(`Array.from(document.querySelectorAll('${section} button.dietary-chip'), button => {
      const rect = button.getBoundingClientRect()
      if (rect.width <= 0 || rect.left < 0 || rect.right > innerWidth || button.scrollWidth > button.clientWidth)
        throw new Error('Preference does not fit at phone width: ' + button.textContent)
      return button.textContent.trim()
    })`)
    assert.equal(options.length, 27)
    assert.ok(options.every(option => option && !option.includes('food_choices.')))
    assert.ok(options.includes(language === 'de' ? 'Schalen- und Krustentiere' : 'Schaal- en schelpdieren'))
  }

  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const fetchFromServer = window.fetch.bind(window);
      const fixture = window.dietaryFixture = { failRead: true, mode: 'fail', writes: [], release: null };
      window.fetch = (resource, options) => {
        if (new URL(resource instanceof Request ? resource.url : resource, location.href).pathname !== '/api/profile')
          return fetchFromServer(resource, options);
        if (options?.method !== 'POST') {
          if (fixture.failRead) {
            fixture.failRead = false;
            return Promise.resolve(Response.json({}, { status: 503 }));
          }
          return fetchFromServer(resource, options);
        }
        fixture.writes.push(JSON.parse(options.body));
        if (fixture.mode === 'fail')
          return Promise.resolve(Response.json({}, { status: 503 }));
        if (fixture.mode === 'hold')
          return new Promise(resolve => { fixture.release = () => resolve(Response.json({ data: {
            handle: 'old-profile', dietaryTags: ['vegan'], allergenExclusions: ['shellfish'], favoriteCuisines: ['ramen'],
          } })); });
        return fetchFromServer(resource, options);
      };
    })()`,
  })
  await cdp.send('Page.navigate', { url: site.origin + '/account' })
  await waitFor(() => cdp.evaluate(`document.querySelector('${section}') && window.dietaryFixture?.failRead === false`), 15_000)
  assert.equal(await cdp.evaluate(`Array.from(document.querySelectorAll('${section} .dietary-chip')).every(button => button.disabled)`), true,
    'A failed profile read cannot leave preference buttons enabled')
  await click(cdp, { selector: `${section} button`, text: 'Try again' })
  await waitFor(async () => await pressed('Vegetarian') && await pressed('Nuts') && await pressed('Ramen & Japanese'), 15_000,
    { label: 'the buyer recovers all three saved preference groups' })

  await click(cdp, chip('Vegan'))
  await waitFor(() => cdp.evaluate(`document.querySelector('${section} [role=alert]')?.textContent.includes('Could not save')`),
    10_000, { label: 'a failed save shows an error' })
  assert.equal(await pressed('Vegan'), false)
  assert.equal(await pressed('Nuts'), true)
  await cdp.evaluate("window.dietaryFixture.mode = 'pass'")
  await click(cdp, chip('Vegan'))
  await waitFor(() => pressed('Vegan'), 10_000, { label: 'retry saves the chosen preference' })
  assert.deepEqual(await cdp.evaluate('window.dietaryFixture.writes'), [
    { dietaryTags: ['vegetarian', 'vegan'] },
    { dietaryTags: ['vegetarian', 'vegan'] },
  ])
  const saved = await profile()
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.data.allergenExclusions, ['nuts'])
  assert.deepEqual(saved.data.favoriteCuisines, ['ramen'])

  await cdp.evaluate("window.dietaryFixture.mode = 'hold'")
  await click(cdp, chip('Halal'))
  await waitFor(() => cdp.evaluate('Boolean(window.dietaryFixture.release)'), 10_000)
  await click(cdp, { selector: 'main button', text: 'Sign out' })
  await signIn('nonna@tipami.test')
  await waitFor(() => cdp.evaluate(`document.querySelector('${section} .dietary-chip:not([disabled])')`), 15_000)
  const newBuyerShellfish = await pressed('Shellfish')
  assert.equal(newBuyerShellfish, false, 'the second fixture account has no shellfish preference')
  await cdp.evaluate('window.dietaryFixture.release()')
  await cdp.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  assert.equal(await pressed('Shellfish'), newBuyerShellfish, 'the previous account’s save response cannot alter the new account')
  assert.equal(await pressed('Vegan'), false)
  console.log('Account recovered a failed food preference read and save, preserved other groups, and discarded the previous buyer’s response.')
}
finally {
  await close()
}
