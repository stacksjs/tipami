import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

const site = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname), 'This test changes preferences only in an isolated demo')
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 })
const section = 'section[aria-labelledby=dietary-profile-heading]'
const chip = (text: string) => ({ selector: `${section} button.dietary-chip`, text })
const pressed = (text: string, panel = section) => cdp.evaluate(`Array.from(document.querySelectorAll('${panel} button.dietary-chip'))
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

const welcome = 'section[aria-labelledby=onboarding-heading]'
const quickChoice = (text: string) => ({ selector: welcome + ' button.dietary-chip', text })

async function registerBuyer(prefix: string, label: string) {
  await cdp.send('Page.navigate', { url: site.origin + prefix + '/account' })
  await click(cdp, { selector: 'main button[role=tab]', text: label })
  for (const [field, value] of [
    ['autocomplete=name', 'Sam Tester'],
    ['type=email', 'first-order-' + crypto.randomUUID() + '@tipami.test'],
    ['type=password', 'Fresh!' + crypto.randomUUID()],
  ] as const) {
    await click(cdp, `main form input[${field}]`)
    await cdp.send('Input.insertText', { text: value })
  }
  await click(cdp, 'main form button[type=submit]')
  await waitFor(() => cdp.evaluate(`!!document.querySelector('#onboarding-heading')?.offsetWidth`), 15_000, { label: 'the new buyer sees onboarding' })
}

async function signOut() {
  await click(cdp, { selector: 'main button', text: 'Sign out' })
  await waitFor(() => cdp.evaluate("!!document.querySelector('main form input[type=email]')?.offsetWidth"), 10_000)
}

async function verifyOnboarding() {
  await registerBuyer('', 'Create account')
  await cdp.evaluate(`(() => {
    const original = window.fetch.bind(window)
    window.fetch = (resource, options) => {
      if (new URL(resource instanceof Request ? resource.url : resource, location.href).pathname === '/api/profile' && options?.method === 'POST') {
        window.fetch = original
        return Promise.resolve(Response.json({}, { status: 503 }))
      }
      return original(resource, options)
    }
  })()`)
  await click(cdp, quickChoice('Vegetarian'))
  await waitFor(() => cdp.evaluate(`!!document.querySelector('${welcome} [role=alert]')?.offsetWidth`), 5000,
    { label: 'a failed onboarding save offers recovery' })
  assert.equal(await pressed('Vegetarian', welcome), false)
  assert.equal(await pressed('Vegetarian'), false)
  assert.deepEqual((await profile()).data.dietaryTags, [])
  await click(cdp, quickChoice('Vegetarian'))
  await waitFor(() => pressed('Vegetarian'), 5000, { label: 'Account reflects the confirmed onboarding choice' })
  await click(cdp, chip('Vegan'))
  await waitFor(() => pressed('Vegan', welcome), 5000, { label: 'onboarding reflects edits from Account' })
  await click(cdp, quickChoice('Ramen & Japanese'))
  await waitFor(() => pressed('Ramen & Japanese'), 5000, { label: 'Account reflects onboarding cuisines' })
  assert.equal(await pressed('Vegetarian', welcome), true)
  assert.equal(await pressed('Vegan'), true)
  const firstFollow = welcome + ' .space-y-2 > div:first-child .taster-follow-btn'
  await click(cdp, firstFollow)
  await waitFor(() => cdp.evaluate(`document.querySelector('${firstFollow}')?.getAttribute('aria-pressed') === 'true'`), 10_000,
    { label: 'follow a suggested taster after registration' })
  await click(cdp, firstFollow)
  await waitFor(() => cdp.evaluate(`document.querySelector('${firstFollow}')?.getAttribute('aria-pressed') === 'false'`), 10_000,
    { label: 'the suggested taster can be unfollowed' })
  assert.equal(await cdp.evaluate(`document.querySelector('${welcome}').scrollWidth <= document.querySelector('${welcome}').clientWidth`), true)
  await click(cdp, { selector: welcome + ' button', text: 'Skip for now' })
  await waitFor(() => cdp.evaluate(`!document.querySelector('#onboarding-heading')?.offsetWidth`), 5000)
  assert.deepEqual((await profile()).data.dietaryTags, ['vegetarian', 'vegan'])
  await cdp.send('Page.navigate', { url: site.origin + '/de/account' })
  await waitFor(async () => await pressed('Vegetarisch') && await pressed('Vegan') && await pressed('Ramen & japanische Küche'), 15_000,
    { label: 'new buyer choices survive a fresh page in German' })
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('#onboarding-heading'))`), false)
  await cdp.send('Page.navigate', { url: site.origin + '/account' })
  await waitFor(() => pressed('Vegetarian'), 15_000)
  await signOut()
  console.log('Registration saved confirmed onboarding choices, synchronized Account, followed a taster and restored preferences in German.')
}

async function verifyDiscoverAfterRegistration() {
  await registerBuyer('/nl', 'Account aanmaken')
  await cdp.evaluate(`(() => {
    const original = window.fetch.bind(window)
    window.fetch = (resource, options) => {
      if (new URL(resource instanceof Request ? resource.url : resource, location.href).pathname !== '/api/profile' || options?.method !== 'POST')
        return original(resource, options)
      window.fetch = original
      return new Promise(resolve => { window.savePreference = () => resolve(original(resource, options)) })
    }
  })()`)
  await click(cdp, quickChoice('Vegetarisch'))
  await waitFor(() => cdp.evaluate(`Boolean(window.savePreference)
    && ['Nu overslaan', 'Klaar, ga naar Ontdekken', 'Vegetarisch'].every(label =>
      [...document.querySelectorAll('${welcome} button')].some(button => button.textContent.trim() === label && button.disabled))`),
    5000, { label: 'the welcome card waits for the save before navigating' })
  assert.equal(await pressed('Vegetarisch', welcome), false)
  await cdp.evaluate('window.savePreference()')
  await waitFor(() => pressed('Vegetarisch', welcome), 5000)
  await click(cdp, { selector: welcome + ' button', text: 'Klaar, ga naar Ontdekken' })
  await waitFor(() => cdp.evaluate(`location.pathname === '/nl/discover' && !!document.querySelector('#discover-filters')`),
    15_000, { label: 'finish opens Discover in the buyer’s language' })
  await cdp.send('Page.navigate', { url: site.origin + '/account' })
  await waitFor(() => pressed('Vegetarian'), 15_000)
  await signOut()
}

try {
  await verifyOnboarding()
  await verifyDiscoverAfterRegistration()
  await signIn('customer@tipami.test')
  assert.equal(await cdp.evaluate(`Boolean(document.querySelector('#onboarding-heading'))`), false)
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
  await signOut()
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
