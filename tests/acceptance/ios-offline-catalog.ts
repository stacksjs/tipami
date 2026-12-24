import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { AcceptanceLocale } from './support/locales'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { acceptanceCopy } from './support/locales'
import { dish, iosDishSteps, restaurant, slug } from './support/demo-kitchen'
import { openIosDestination } from './support/ios-navigation'
import { createOfflineCatalogProbe } from './offline-catalog'

export async function prepareIosOfflineCatalog(origin: string, locales: readonly AcceptanceLocale[]) {
  const addDish = await iosDishSteps(origin)
  const steps: SimulatorStep[] = []
  const checkpoints = new Map<string, () => void | Promise<void>>()
  const probe = createOfflineCatalogProbe()
  // The app relay stays unbound until the first launch has shown its error.
  const initial = acceptanceCopy('en')
  steps.push(
    { command: 'expectexact', text: initial.t('native.browse.load_failed'), seconds: 35 },
    { command: 'labelid', id: 'native-home-retry', text: initial.t('common.retry') },
    { command: 'shot', name: 'disconnected-launch' },
    { command: 'exec', name: 'connect-catalog' },
    { command: 'tapid', text: 'native-home-retry' },
    { command: 'exec', name: 'cold-catalog-restored' },
    { command: 'expectid', text: 'native-home-partner-card', seconds: 35 },
    { command: 'absentid', text: 'native-home-retry' },
  )
  checkpoints.set('cold-catalog-restored', probe.finish)
  let previousLocale: AcceptanceLocale = 'en'

  for (const [index, locale] of locales.entries()) {
    const copy = acceptanceCopy(locale)
    const option = nativeLanguageOptions.find(item => item.code === locale)!
    steps.push(
      ...openIosDestination(acceptanceCopy(previousLocale).t('nav.account'), index === 0),
      { command: 'expectid', text: 'native-account-scroll', seconds: 25 },
    )
    if (locale !== previousLocale) {
      const id = `native-language-${locale}`
      const selectedLabel = copy.t('native.account.language_selected', { language: option.label })
      steps.push(
        { command: 'scrollto', text: id },
        { command: 'tapid', text: id },
        { command: 'expectexact', text: selectedLabel, seconds: 20 },
        { command: 'labelid', id, text: selectedLabel },
      )
    }
    previousLocale = locale

    for (const screen of ['home', 'discover'] as const) {
      const start = `offline-${locale}-${screen}`
      const retry = `native-${screen}-retry`
      steps.push(
        { command: 'exec', name: start },
        screen === 'home'
          ? { command: 'tab', text: copy.t('nav.home') }
          : { command: 'openurl', url: 'tipami://discover?region=wuppertal&fulfilment=pickup&partners=1' },
      )
      checkpoints.set(start, () => probe.begin(locale, screen))
      for (const [step, expectedStatus] of [['retry', 503], ['recover', 200]] as const) {
        const name = `${start}-${step}`
        steps.push(
          screen === 'home'
            ? { command: 'expectid', text: retry, seconds: 20 }
            : { command: 'scrollto', text: retry },
          { command: 'expectexact', text: copy.t('common.retry'), seconds: 20 },
          { command: 'exec', name },
          { command: 'tapid', text: retry },
        )
        checkpoints.set(name, () => probe.next(expectedStatus))
      }
      const finish = `${start}-finish`
      steps.push(
        { command: 'exec', name: finish },
        { command: 'expectid', text: screen === 'home' ? 'native-home-partner-card' : 'native-discover-card', seconds: 35 },
        { command: 'absentid', text: retry },
      )
      checkpoints.set(finish, probe.finish)
    }
  }

  const menuAttempts: { name: string, status: 503 | 200, reads: { status: number, language: string }[] }[] = []
  const menuCopy = acceptanceCopy(previousLocale)
  const basket = menuCopy.t('native.basket.view', { count: 1 })

  function menuAttempt(name: string, status: 503 | 200): SimulatorStep {
    checkpoints.set(name, () => {
      verifyMenuAttempt()
      menuAttempts.push({ name, status, reads: [] })
    })
    return { command: 'exec', name }
  }

  function verifyMenuAttempt() {
    const attempt = menuAttempts.at(-1)
    if (!attempt)
      return

    assert(attempt.reads.length > 0 && attempt.reads.every(read => read.status === attempt.status && read.language === previousLocale),
      `The installed app must receive the expected ${attempt.status} menu response in ${previousLocale} during ${attempt.name}`)
  }

  checkpoints.set('menu-return-request', async () => {
    await waitFor(() => menuAttempts.at(-1)?.reads.length, 12_000, { label: 'the retained restaurant to request its menu on return' })
  })

  const retryMenu = (): SimulatorStep[] => [
    { command: 'expectexact', text: restaurant, seconds: 30 },
    { command: 'expectexact', text: menuCopy.t('native.basket.menu_load_failed'), seconds: 25 },
    { command: 'labelid', id: 'native-retry-menu', text: menuCopy.t('common.retry') },
  ]
  steps.push(
    menuAttempt('menu-first-outage', 503),
    { command: 'openurl', url: `tipami://places/${slug}` },
    { command: 'expectid', text: 'native-place-scroll', seconds: 40 },
    ...retryMenu(),
    menuAttempt('menu-first-recovery', 200),
    { command: 'tapid', text: 'native-retry-menu' },
    { command: 'scrollto', text: 'native-menu-search' },
    { command: 'typeid', id: 'native-menu-search', text: dish },
    { command: 'valueid', id: 'native-menu-search', text: dish },
    { command: 'return' },
    { command: 'expectexact', text: dish, seconds: 25 },
    ...addDish(menuCopy.t('cart.add')),
    { command: 'tapid', text: 'native-dish-add-cta' },
    { command: 'expectexact', text: basket, seconds: 20 },
    { command: 'tapid', text: 'native-review-checkout' },
    { command: 'expectid', text: 'native-place-addons', seconds: 20 },
    { command: 'tapexact', text: menuCopy.t('checkout.no_thanks') },
    { command: 'expectid', text: 'native-checkout-scroll', seconds: 35 },
    // Checkout also reads the menu. Its scroll view mounts during loading,
    // before the basket and fulfilment controls are ready.
    { command: 'expectid', text: 'native-checkout-fulfilment-pickup', seconds: 25 },
    { command: 'labelid', id: 'native-checkout-fulfilment-pickup', text: menuCopy.t('order.pickup') },
    menuAttempt('menu-return-outage', 503),
    { command: 'back' },
    { command: 'expectid', text: 'native-place-scroll', seconds: 35 },
    { command: 'exec', name: 'menu-return-request' },
    ...retryMenu(),
    { command: 'labelid', id: 'native-review-checkout', text: basket },
    menuAttempt('menu-return-recovery', 200),
    { command: 'tapid', text: 'native-retry-menu' },
    { command: 'scrollto', text: 'native-menu-search' },
    { command: 'valueid', id: 'native-menu-search', text: dish },
    { command: 'expectexact', text: dish, seconds: 25 },
    { command: 'labelid', id: 'native-review-checkout', text: basket },
    { command: 'absentid', text: 'native-retry-menu' },
    { command: 'shot', name: 'recovered-restaurant-menu' },
  )

  return {
    steps,
    evidence: probe.evidence,
    beginColdRecovery: probe.beginColdRecovery,
    menuEvidence: menuAttempts,
    async checkpoint(name: string) {
      const checkpoint = checkpoints.get(name)
      if (!checkpoint)
        return false
      await checkpoint()
      return true
    },
    matchingRequest(url: URL, request: Request) {
      const attempt = menuAttempts.at(-1)
      if (!attempt || request.method !== 'GET' || url.pathname !== `/api/businesses/${slug}/menu`)
        return probe.matchingRequest(url, request)

      return {
        unavailable: attempt.status === 503,
        record(status: number) {
          const language = request.headers.get('accept-language') ?? ''
          attempt.reads.push({ status, language })
          console.log(`Installed menu ${attempt.name} returned ${status} (${language})`)
        },
      }
    },
    verify() {
      verifyMenuAttempt()
      assert.deepEqual(menuAttempts.map(attempt => attempt.status), [503, 200, 503, 200])
      return probe.verify(locales)
    },
  }
}
