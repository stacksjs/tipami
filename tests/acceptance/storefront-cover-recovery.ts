import { strict as assert } from 'node:assert'
import { launch, waitFor } from '@stacksjs/testing/browser'

const site = new URL(Bun.argv[2] ?? 'http://127.0.0.1:47247')
assert(['127.0.0.1', 'localhost', '[::1]'].includes(site.hostname), 'This journey exercises a local seeded storefront')
const { cdp, close } = await launch({ shared: false, headless: true, viewport: { width: 320, height: 720, mobile: true }, startTimeoutMs: 60_000 })
const photoPath = '/images/logos/tipami-app.png'
const brokenPath = '/images/cover-recovery-fixture-missing.png'
const image = 'img[data-cover-recovery-fixture]'
function placeholder(hash: string) {
  return cdp.evaluate<string | undefined>(`(() => {
    const frame = document.querySelector('${image}')?.closest('.cover');
    return frame?.dataset.blurred === ${JSON.stringify(hash)} ? frame.style.backgroundImage : undefined;
  })()`)
}
const read = () => cdp.evaluate<{ loaded: boolean, failed: boolean, width: number, hidden: boolean, opacity: number } | null>(`(() => {
  const photo = document.querySelector('${image}');
  return photo && {
    loaded: photo.hasAttribute('data-loaded'),
    failed: photo.hasAttribute('data-failed'),
    width: photo.naturalWidth,
    hidden: getComputedStyle(photo).display === 'none',
    opacity: Number(getComputedStyle(photo).opacity),
  };
})()`)

function setSource(path: string) {
  return cdp.evaluate(`document.querySelector('${image}').src = ${JSON.stringify(path)}`)
}

try {
  const listingPhoto = '[data-discover-slug="zur-schwebenden-laterne"] img.cover-photo'
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
  await cdp.send('Page.navigate', { url: site.origin + '/discover?region=wuppertal&q=Mettwurstchen' })
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector('${listingPhoto}')?.getClientRects().length)`), 15_000,
    { label: 'the filtered Discover listing photo' })
  await cdp.evaluate(`(() => {
    const photo = document.querySelector('${listingPhoto}');
    photo.setAttribute('data-cover-recovery-fixture', '');
    photo.loading = 'eager';
    photo.removeAttribute('srcset');
    photo.src = ${JSON.stringify(brokenPath)};
  })()`)
  await waitFor(async () => (await read())?.failed, 10_000, { label: 'the missing photo uses the fallback' })
  assert.equal((await read())?.hidden, true)

  const palette = await cdp.evaluate<boolean>(`(() => {
    const cover = document.querySelector('${listingPhoto}').closest('.cover');
    const colors = getComputedStyle(cover);
    return Boolean(cover.dataset.hue && cover.dataset.hueEnd)
      && colors.getPropertyValue('--h').trim() === cover.dataset.hue
      && colors.getPropertyValue('--h2').trim() === cover.dataset.hueEnd;
  })()`)
  assert(palette, 'The fallback uses both colors supplied by the listing')

  async function setBlur(mean: number) {
    const hash = Buffer.from([mean, ...Array.from({ length: 15 }, () => 0)]).toString('base64')
    await cdp.evaluate(`(() => {
      const frame = document.querySelector('${image}').closest('.cover');
      frame.dataset.blur = ${JSON.stringify(hash)};
      frame.scrollIntoView();
    })()`)
    return hash
  }

  const firstHash = await setBlur(0)
  const firstPlaceholder = await waitFor(async () => {
    const background = await placeholder(firstHash)
    return background?.includes('data:image/bmp') && background
  }, 10_000, { label: 'the nearby listing decodes its blur lazily' })
  assert.equal(await cdp.evaluate(`getComputedStyle(document.querySelector('${image}').closest('.cover')).backgroundSize`), 'cover')
  const nextHash = await setBlur(255)
  await waitFor(async () => {
    const background = await placeholder(nextHash)
    return background?.includes('data:image/bmp') && background !== firstPlaceholder
  }, 10_000, { label: 'a changed blur replaces the earlier photo’s placeholder' })

  await setSource(photoPath)
  await waitFor(async () => Boolean((await read())?.width), 10_000, { label: 'the replacement photo downloads' })
  await waitFor(async () => {
    const state = await read()
    return state?.loaded && !state.failed && !state.hidden && state.opacity > 0
  }, 5_000, { label: 'the replacement photo becomes visible on the same listing card' })

  await setSource(brokenPath + '?retry')
  await waitFor(async () => {
    const state = await read()
    return state?.failed && !state.loaded && state.hidden
  }, 10_000, { label: 'a later failure returns to the fallback' })

  await setSource(photoPath)
  await waitFor(async () => {
    const state = await read()
    return state?.loaded && !state.failed && !state.hidden && state.opacity > 0
  }, 10_000, { label: 'the cached replacement photo is shown again' })
  console.log('Discover listing photos recover on the same card after a failed image and a cached retry.')
}
finally {
  await close()
}
