import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { translateFor } from '../../app/Actions/Locale/translate'

const origin = new URL(Bun.argv[2] ?? 'https://tipami.org').origin
const { cdp, close } = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 720, mobile: true } })
try {
  let referralReads = 0
  await cdp.send('Network.enable')
  cdp.on('Network.requestWillBeSent', ({ request }) => {
    if (request.method === 'GET' && new URL(request.url).pathname === '/api/referrals')
      referralReads++
  })
  for (const language of ['en', 'de', 'nl'] as const) {
    const path = language === 'en' ? '/orders' : '/' + language + '/orders'
    await cdp.send('Page.navigate', { url: origin + path })
    await waitFor(() => cdp.evaluate(`location.pathname === '${path}'`))
    await click(cdp, { selector: 'button[aria-controls="referral-content"]', text: translateFor('referrals.title', language) })
    const message = translateFor('referrals.session_required', language)
    await waitFor(() => cdp.evaluate(`document.getElementById('referral-content')?.innerText.includes(${JSON.stringify(message)})`),
      15_000, { label: 'Guest sign-in guidance in ' + language })
    const readsBeforeChange = referralReads
    await cdp.evaluate("window.dispatchEvent(new Event('tipami:account-changed'))")
    await waitFor(() => referralReads > readsBeforeChange, 5000, { label: 'Open referrals refresh for the new session' })
    await waitFor(() => cdp.evaluate(`document.getElementById('referral-content')?.innerText.includes(${JSON.stringify(message)})`),
      15_000, { label: 'Guest guidance after account change in ' + language })
    assert.equal(referralReads - readsBeforeChange, 1, 'One referral refresh per account change')
    assert.equal(await cdp.evaluate(`document.querySelectorAll('#referral-content section, #referral-content input').length`), 0)
    assert(await cdp.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Referral guidance fits the narrow screen')
  }
  console.log('Guest referral guidance in English, German and Dutch fits at 320px and offers no unauthorized actions.')
}
finally {
  await close()
}
