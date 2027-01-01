import { strict as assert } from 'node:assert'
import { click, launch, waitFor } from '@stacksjs/testing/browser'
import { storefrontStylesheet } from './storefront-stylesheet'

const origin = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247').origin
const browser = await launch({ shared: false, headless: true, startTimeoutMs: 60_000, viewport: { width: 320, height: 568, mobile: true } })
const { cdp } = browser

function systemScheme(value: 'dark' | 'light') {
  return cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] })
}

function expectTheme(mode: 'dark' | 'light', control: string) {
  return waitFor(() => cdp.evaluate<boolean>(`(() => {
    const root = document.documentElement;
    const buttons = Array.from(document.querySelectorAll('footer button.lang-option[aria-pressed="true"]'));
    const muted = document.querySelector('footer .web-text-ink-soft');
    return Boolean(muted) && getComputedStyle(muted).color === ${JSON.stringify(mode === 'dark' ? 'rgb(163, 163, 171)' : 'rgb(95, 95, 102)')}
      && root?.dataset.theme === ${JSON.stringify(mode)}
      && getComputedStyle(root).getPropertyValue('--paper').trim() === ${JSON.stringify(mode === 'dark' ? '#19191b' : '#ffffff')}
      && buttons.length === 1 && buttons[0].textContent.trim() === ${JSON.stringify(control)};
  })()`), 15_000, { label: `the ${control} selection displays the ${mode} storefront palette` })
}

try {
  const html = await (await fetch(origin + '/')).text()
  const bootstrap = html.indexOf('data-stx-appearance-bootstrap')
  const stylesheet = html.search(new RegExp(String.raw`<link\b[^>]*\bhref="${storefrontStylesheet.source}"`))
  assert(bootstrap >= 0 && bootstrap < stylesheet, 'The STX appearance script runs before the storefront stylesheet')

  await systemScheme('light')
  const { identifier } = await cdp.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
    source: 'localStorage.setItem("tipami.theme", "dark")',
  })
  await cdp.send('Page.navigate', { url: origin + '/' })
  await expectTheme('dark', 'Dark')
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })

  await click(cdp, { selector: 'footer button.lang-option', text: 'Light' })
  await expectTheme('light', 'Light')
  await systemScheme('dark')
  await expectTheme('light', 'Light')

  await click(cdp, '#lang-switch a[data-lang=de]')
  await waitFor(() => cdp.evaluate('document.documentElement.lang === "de"'), 15_000, { label: 'German storefront' })
  await expectTheme('light', 'Hell')
  await cdp.send('Page.reload')
  await expectTheme('light', 'Hell')

  await click(cdp, { selector: 'footer button.lang-option', text: 'System' })
  await expectTheme('dark', 'System')
  await systemScheme('light')
  await expectTheme('light', 'System')
  await systemScheme('dark')
  await expectTheme('dark', 'System')

  const storedPreference = await cdp.evaluate<string>('localStorage.getItem("tipami.theme")')
  await cdp.evaluate(`(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key === 'tipami.theme')
        throw new DOMException('Appearance storage is full', 'QuotaExceededError');
      return save.call(this, key, value);
    };
  })()`)
  await click(cdp, { selector: 'footer button.lang-option', text: 'Hell' })
  await expectTheme('light', 'Hell')
  assert.equal(await cdp.evaluate('localStorage.getItem("tipami.theme")'), storedPreference)
  console.log('Storefront appearance restores a saved theme, persists a manual choice through language changes and reloads, and follows the system when selected.')
}
finally {
  await browser.close()
}
